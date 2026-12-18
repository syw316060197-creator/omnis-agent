<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { Activity, Archive, ArrowDown, ArrowUp, ArrowUpRight, BookOpen, Check, ChevronDown, ChevronRight, Circle, CircleHelp, Clipboard, CornerDownLeft, FileCode2, FileText, Folder, FolderGit2, FolderOpen, FolderPlus, Image, ListTodo, LoaderCircle, Menu, MessageSquare, Paperclip, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Pencil, Plus, RotateCcw, Search, Settings2, ShieldCheck, Sparkles, Square, Terminal, UserRound, WifiOff, Wrench, X } from 'lucide-vue-next'
import type { Asset, Memory, Message, Session, SessionDetail, TextAttachment, Turn, Workspace } from '../shared/types'
import type { EvolutionOverview, ExecutionTrace } from '../shared/evolution'
import type { TaskIntentDraft, TaskIntentHandoff, TaskIntentMode } from '../shared/task-intent'
import { api, errorText } from './api'
import { formatCost, formatDate, formatTime, statusLabels, taskActivity } from './state'
import { canEmbedPreview } from './preview'
import { hasExplicitCriteria, useWorkbench } from './useWorkbench'
import TurnError from './components/TurnError.vue'
import MessageBody from './components/MessageBody.vue'
import ResourcePanel from './components/ResourcePanel.vue'
import type { DocumentReference, PanelTab, SourceMessage } from './components/ResourcePanel.vue'
import WorkbenchSidebar from './components/WorkbenchSidebar.vue'
import HelpGuide from './components/HelpGuide.vue'
const WorkbenchSearch = defineAsyncComponent(() => import('./components/WorkbenchSearch.vue'))
const LibraryPanel = defineAsyncComponent(() => import('./components/LibraryPanel.vue'))
const TaskCenter = defineAsyncComponent(() => import('./components/TaskCenter.vue'))
const ReferencePicker = defineAsyncComponent(() => import('./components/ReferencePicker.vue'))
const SettingsDialog = defineAsyncComponent(() => import('./components/SettingsDialog.vue'))
const ForgePanel = defineAsyncComponent(() => import('./components/ForgePanel.vue'))
import TurnTrace from './components/TurnTrace.vue'
import CollaborationPanel from './components/CollaborationPanel.vue'
import NativeSessionStatus from './components/NativeSessionStatus.vue'
import TurnAcceptance from './components/TurnAcceptance.vue'
import TaskPreflight from './components/TaskPreflight.vue'
import TaskIntentComposer from './components/TaskIntentComposer.vue'
import { appendPageText, codingCollaborationBlocker, engineModel, engineStatusLabel, readTextAttachments, taskKindBlocker, taskKindLabels } from './workbench'
import { saveReplyAsDocument } from './documents'
import { stageTaskIntentDocument } from './task-intent'
import { attachmentBytes, assertAttachmentLimits, ATTACHMENT_ACCEPT, readAttachments, requestSummary } from './attachments'
import { parseWorkbenchRoute, workbenchPath, type WorkbenchRoute } from './navigation'

const app = useWorkbench()
const { localAction, notices, bootstrap, detail, authenticated, initialized, connection, error, busy, loadingSession, historyLoading, historyError, workspaceId, sessionId, archived, prompt, engineId, taskKind, collaboration, autoDelegate, autoDelegationError, autoDelegationAvailable, childEngineId, childModel, nestedAnalysis, attachments, criteriaDraft, criteriaSuggestion, attachmentRecoveryError, needsAttachmentRecovery, streamingDrafts, collaborationDetails, collaborationLoading, collaborationErrors, compatibilityError, codingCollaborationError, codingCollaborationAvailable, analysisChildEngines, collaborationError, submissionError, revision, workspace, sessionStates, engines, selectedEngine, pending, usage, activeTurns, turnProgress } = app
const startGeneral = app.startGeneral
const loginToken = ref('')
const sidebarOpen = ref(false)
const sidebarCollapsed = ref(false)
const toolsOpen = ref(false)
const desktopInspectorOpen = ref(false)
const route = ref(parseWorkbenchRoute(window.location.pathname, window.location.search))
const mainView = ref(route.value.view)
const capabilityDeepLink = ref(route.value.capabilityId)
const wide = ref(canEmbedPreview(window.innerWidth))
const viewportWidth = ref(window.innerWidth)
const activeTab = ref<PanelTab>('files')
const inspectorPinned = ref(false)
const recommendedTab = ref<PanelTab | null>(null)
const searchOpen = ref(false)
const taskCenterOpen = ref(false)
const initialSchedules = ref(false)
watch(taskCenterOpen, open => { if (!open) initialSchedules.value = false })
const libraryOpen = ref(false)
const composerOptionsOpen = ref(false)
const composerOptions = ref<HTMLElement | null>(null)
watch(composerOptionsOpen, open => {
  if (open) void nextTick(() => composerOptions.value?.scrollIntoView?.({ block: 'nearest' }))
})
const intentMode = ref<TaskIntentMode>('smart')
const taskIntentDraft = ref<TaskIntentDraft | null>(null)
const codingIntentPending = ref<TaskIntentDraft | null>(null)
const codingIntentConsent = ref(false)
const referencePickerOpen = ref(false)
const documentSource = ref<SourceMessage | null>(null)
const documentAssetId = ref<string | null>(null)
const documentIntentDraftId = ref<string | null>(null)
const dirtyDocuments = ref(new Set<string>())
const referenceNotice = ref('')
const previewAttachment = shallowRef<(typeof attachments.value)[number] | null>(null)
const settingsOpen = ref(false)
const settingsDialog = ref<InstanceType<typeof SettingsDialog> | null>(null)
const workspaceDialog = ref(false)
const workspaceKind = ref<'general' | 'project'>('general')
const workspaceName = ref('')
const workspacePath = ref('')
const workspaceRenameDialog = ref(false)
const editingWorkspaceId = ref<string | null>(null)
const editingWorkspaceName = ref('')
const dialogBusy = ref(false)
const dialogError = ref('')
const renameDialog = ref(false)
const renamingSessionId = ref<string | null>(null)
const sessionTitle = ref('')
const memoryDialog = ref(false)
const memoryTitle = ref('')
const memoryContent = ref('')
const memorySource = ref<string | null>(null)
const memorySession = ref<string | null>(null)
const memoryTooLong = computed(() => memoryContent.value.length > 12000)
const queueOpen = ref(false)
const turnBusy = ref<string | null>(null)
const copiedMessage = ref<string | null>(null)
const scrollArea = ref<HTMLElement | null>(null)
const composerInput = ref<HTMLTextAreaElement | null>(null)
const attachmentInput = ref<HTMLInputElement | null>(null)
const attachmentError = ref(''), attachmentReading = ref(false), dragging = ref(false)
const traces = shallowRef<ExecutionTrace[]>([])
let attachmentEpoch = 0, traceEpoch = 0
let scrollEpoch = 0
const followsBottom = ref(true)
const desktopPickerAvailable = !!window.omnis?.pickDirectory

let initialSendMode: 'ctrl-enter' | 'enter' = 'ctrl-enter'
try {
  if (localStorage.getItem('omnis.sendMode') === 'enter') initialSendMode = 'enter'
} catch { /* Ignore storage errors. */ }
const sendMode = ref<'ctrl-enter' | 'enter'>(initialSendMode)
function toggleSendMode() {
  sendMode.value = sendMode.value === 'ctrl-enter' ? 'enter' : 'ctrl-enter'
  try { localStorage.setItem('omnis.sendMode', sendMode.value) } catch { /* Ignore storage errors. */ }
}

const nowTick = ref(Date.now())
let clockTimer: ReturnType<typeof setInterval> | undefined
watch(() => activeTurns.value.length > 0, hasActive => {
  if (hasActive && !clockTimer) {
    nowTick.value = Date.now()
    clockTimer = setInterval(() => { nowTick.value = Date.now() }, 1000)
  } else if (!hasActive && clockTimer) {
    clearInterval(clockTimer)
    clockTimer = undefined
  }
}, { immediate: true })

const modalOpen = computed(() => settingsOpen.value || workspaceDialog.value || workspaceRenameDialog.value || renameDialog.value || memoryDialog.value || searchOpen.value || taskCenterOpen.value || libraryOpen.value || referencePickerOpen.value || !!codingIntentPending.value)
const agentTurnId = ref<string | null>(null)
const agentClose = ref<HTMLButtonElement | null>(null)
const inspectorVisible = computed(() => !agentTurnId.value && mainView.value === 'chat' && (wide.value ? desktopInspectorOpen.value : toolsOpen.value) && !modalOpen.value && !sidebarOpen.value)
const connectionLabel = computed(() => ({ connecting: '连接中', online: '主机在线', reconnecting: '重连中', offline: '主机离线' })[connection.value])
const intent = ref<InstanceType<typeof TaskIntentComposer> | null>(null)
const reviewing = computed(() => !pending.value && !!intent.value?.review)
const primaryLabel = computed(() => pending.value ? '重试确认提交' : reviewing.value ? intent.value?.target === 'schedule' ? '预览计划' : intent.value?.target === 'coding' ? '确认权限' : '核对目标' : activeTurns.value.length ? '加入队列' : '发送任务')
const canSubmit = computed(() => connection.value === 'online' && !!prompt.value.trim() && !busy.value && !attachmentReading.value && !needsAttachmentRecovery.value && (!!pending.value || reviewing.value || (!!localAction.value && intent.value?.target === 'chat') || (!submissionError.value && !!selectedEngine.value?.ready)))
const undoPrompt = ref('')
const visitedForge = ref(mainView.value === 'capabilities')
const savingReply = ref('')
const savedReplies = ref(new Map<string, Asset>())
const preflight = ref<InstanceType<typeof TaskPreflight> | null>(null)
const effectiveKind = computed(() => pending.value?.taskKind ?? (intent.value?.analysis ? 'analysis' : taskKind.value))
const executionScope = computed(() => effectiveKind.value === 'coding'
  ? '编程 · 可修改工作区文件并执行命令'
  : effectiveKind.value === 'analysis' ? '分析 · 只读查看项目文件和资料'
    : taskKind.value === 'conversation' && selectedEngine.value?.capabilities.nativeChat ? '对话 · 原生只读会话' : '对话 · 整理想法与创作内容')
const collaborationSummary = computed(() => autoDelegate.value ? '自动协作 · ' + automaticBudget.value : collaboration.value ? (taskKind.value === 'coding' ? '协作编码' : '协作分析') + (childModel.value ? ' · ' + childModel.value : '') + (nestedAnalysis.value ? ' · 允许追问' : '') : '')
const attachmentTotal = computed(() => `${(attachmentBytes(attachments.value) / 1024).toFixed(1)} KiB · ${attachments.value.length}/4`)
const attachmentPreview = computed(() => {
  const selected = previewAttachment.value
  return selected && attachments.value.includes(selected) ? selected : null
})
watch(attachmentPreview, selected => { if (!selected) previewAttachment.value = null })
const intentSources = computed(() => attachments.value.filter((item): item is TextAttachment => !item.kind || item.kind === 'text').map(({name, content, assetId, assetVersion}) => ({ name, content, ...(assetId && assetVersion !== undefined ? {assetId, assetVersion} : {}) })))
const collaborationModels = computed(() => {
  const selectedEngine = childEngineId.value || engineId.value
  const model = engineModel(bootstrap.value?.settings, selectedEngine)
  return model ? [model] : []
})
const selectedModel = computed(() => engineModel(bootstrap.value?.settings, engineId.value))
const collaborationLimit = computed(() => bootstrap.value?.settings.maxCollaborationTasks ? '每批最多 ' + bootstrap.value.settings.maxCollaborationTasks + ' 项' : '每批不限条数')
const automaticTools = computed(() => engines.value.filter(engine => engine.id !== engineId.value && engine.ready && engine.capabilities.textDelegation && (bootstrap.value?.settings.delegationEngines ?? []).includes(engine.id as 'codex')).map(engine => engine.name).join('、'))
const automaticBudget = computed(() => bootstrap.value?.settings.delegationTokenBudget ? bootstrap.value.settings.delegationTokenBudget.toLocaleString() + ' tokens/轮' : 'Token 预算不限')
const allSessions = computed(() => bootstrap.value?.sessions ?? [])
const codingIntentEngine = computed(() => engines.value.find(item => item.id === 'codex'))
const codingIntentWorkspace = computed(() => bootstrap.value?.workspaces.find(item => item.id === codingIntentPending.value?.scope.workspaceId))
const codingIntentBlocker = computed(() => {
  const draft = codingIntentPending.value
  if (!draft) return ''
  if (draft.scope.workspaceId !== workspaceId.value) return '请切换到草稿指定的工作区后，再重新打开隔离编码草稿。'
  if (draft.scope.sessionId !== sessionId.value || draft.goal.trim() !== prompt.value.trim() || draft.sources.length !== intentSources.value.length || draft.sources.some((src, i) => src.name !== intentSources.value[i]?.name || src.content !== intentSources.value[i]?.content)) return '对话、目标或资料已变化。请返回重新提交。'
  if (pending.value || busy.value || attachmentReading.value || connection.value !== 'online') return '请等待对话与主机就绪。'
  if (!codingIntentWorkspace.value?.isGit) return '请先连接一个 Git 项目，再授权隔离编程。'
  if (!codingIntentEngine.value) return '请先在设置中连接 Codex，再授权隔离编程。'
  if (attachments.value.some(item => item.kind === 'image')) return '隔离编程暂不支持图片。请移除图片，或切回对话。'
  return codingCollaborationBlocker(codingIntentWorkspace.value, codingIntentEngine.value)
})
const canConfirmCodingIntent = computed(() => !!codingIntentPending.value && codingIntentConsent.value && !codingIntentBlocker.value)
const traceByTurn = computed(() => new Map(traces.value.map(trace => [trace.turnId, trace])))
const globalActiveCount = computed(() => (bootstrap.value?.stats.running ?? 0) + (bootstrap.value?.stats.queued ?? 0))
const cancellingAll = ref(false)
const turnById = computed(() => new Map(detail.value?.turns.map(turn => [turn.id, turn]) ?? []))
const displayedMessages = computed(() => (detail.value?.messages ?? []).map(message => {
  const turn = message.role === 'user' ? turnById.value.get(message.turnId) : undefined
  const files = turn?.textAttachments ?? []
  const images = turn?.images ?? []
  return { message, text: turn?.userPrompt ?? message.content, files, images, hasFiles: !!(files.length || images.length) }
}))
const agentTurn = computed(() => agentTurnId.value && turnById.value.get(agentTurnId.value) || null)
const sideBySide = computed(() => viewportWidth.value >= 820 && !wide.value && mainView.value === 'chat' && (!!agentTurn.value || toolsOpen.value))
const compactNavigation = computed(() => sideBySide.value && viewportWidth.value < 1060)
function expandNavigation() {
  if (compactNavigation.value) {
    toolsOpen.value = false
    agentTurnId.value = null
  }
  sidebarCollapsed.value = false
}
watch([workspaceId, sessionId, mainView], () => { agentTurnId.value = null })
watch(agentTurn, turn => { if (!turn?.collaboration) agentTurnId.value = null })
function showAgents(id: string) {
  agentTurnId.value = id
  void nextTick(() => agentClose.value?.focus?.())
}
function closeAgents() {
  const id = agentTurnId.value
  agentTurnId.value = null
  if (id) void nextTick(() => document.getElementById?.('agent-trigger-' + id)?.focus())
}
const messageTurnIds = computed(() => new Set(detail.value?.messages.map(message => message.turnId) ?? []))
const detachedCollaborations = computed(() => detail.value?.turns.filter(turn => turn.collaboration === true && !messageTurnIds.value.has(turn.id)) ?? [])
const collaborationMessageIds = computed(() => {
  const owners = new Map<string, string>()
  for (const message of detail.value?.messages ?? []) {
    if (turnById.value.get(message.turnId)?.collaboration !== true) continue
    if (!owners.has(message.turnId) || message.role === 'assistant') owners.set(message.turnId, message.id)
  }
  return new Set(owners.values())
})
const acceptanceMessageIds = computed(() => {
  const owners = new Map<string, string>()
  for (const message of detail.value?.messages ?? []) {
    const turn = turnById.value.get(message.turnId)
    if (message.role !== 'assistant' || turn?.status !== 'completed' || !hasExplicitCriteria(turn)) continue
    owners.set(message.turnId, message.id)
  }
  return new Set(owners.values())
})
const attentionTurn = computed(() => {
  const latest = detail.value?.turns.at(-1)
  return latest && !detail.value?.history?.hasNewer && ['failed', 'interrupted'].includes(latest.status) ? latest : null
})
const apiAvailable = computed(() => engines.value.some(engine => engine.id === 'openai' && engine.ready))
const canEditFailed = computed(() => !busy.value && !pending.value && !prompt.value && !criteriaDraft.value && !attachments.value.length && !needsAttachmentRecovery.value && !attachmentReading.value)
const canSwitchFailedChat = computed(() => {
  const turn = attentionTurn.value
  return turn?.engineId === 'codex' && turn.taskKind === 'conversation' && !turn.collaboration && !turn.autoDelegate && !turn.images?.length && !collaboration.value && !autoDelegate.value && canEditFailed.value
})
function switchFailedChatToApi() {
  const turn = attentionTurn.value
  if (!turn || !canSwitchFailedChat.value || !apiAvailable.value) return
  taskKind.value = 'conversation'
  engineId.value = 'openai'
  if (hasExplicitCriteria(turn)) app.setCriteriaDraft(turn.completionCriteria!)
  editRequest(turn)
}
const activity = computed(() => taskActivity(activeTurns.value, connection.value))
const stepLabels: Record<string, string> = { command: '命令', file: '文件', tool: '工具', message: '消息' }
const starterPrompts = [
  { label: '整理文稿', prompt: '把这些想法整理成一份清晰的文稿' },
  { label: '分析资料', prompt: '帮我分析资料，提炼结论和下一步' },
  { label: '梳理项目', prompt: '梳理这个项目，找出值得改进的地方' },
]
let previousFocus: HTMLElement | null = null
const roleLabels = { user: '你', assistant: 'OmnisAgent', tool: '工具', system: '系统' }

function toggleInspector() {
  if (agentTurnId.value) { openTool(activeTab.value); return }
  if (wide.value) desktopInspectorOpen.value = !desktopInspectorOpen.value
  else toolsOpen.value = !toolsOpen.value
}
function openTool(tab: PanelTab) {
  agentTurnId.value = null
  activeTab.value = tab
  if (wide.value) desktopInspectorOpen.value = true
  else toolsOpen.value = true
}
function recommendTool(tab: PanelTab) {
  recommendedTab.value = tab
  if (!inspectorPinned.value && !agentTurnId.value) openTool(tab)
}
function showArtifacts() { sidebarOpen.value = false; navigateView('chat'); openTool('assets') }
const goalEntry = ref(false)
async function showGoals() {
  if (!workspaceId.value) await startGeneral()
  if (!workspaceId.value) return
  taskIntentDraft.value = null
  goalEntry.value = true
  sidebarOpen.value = false
  taskCenterOpen.value = true
}
async function createScheduledSession(id: string) {
  if (busy.value) return
  if (id && id !== workspaceId.value) app.selectWorkspace(id)
  if (!workspaceId.value) await startGeneral()
  await app.createSession()
}
async function returnToComposer() {
  closeModal()
  navigateView('chat')
  await nextTick()
  composerInput.value?.focus()
}
function showTasks() { taskIntentDraft.value = null; goalEntry.value = false; taskCenterOpen.value = true; sidebarOpen.value = false }
function openIntentTaskCenter(handoff: TaskIntentHandoff) {
  const draft = handoff.draft
  if (draft.scope.workspaceId && draft.scope.workspaceId !== workspaceId.value) {
    referenceNotice.value = '任务草稿属于其他工作区。请先切换到该工作区，再重新打开草稿。'
    return
  }
  if (handoff.target === 'workflow' && !workspaceId.value) {
    referenceNotice.value = '自主目标需要明确的工作区。请先选择或创建工作区。'
    return
  }
  taskIntentDraft.value = draft
  goalEntry.value = handoff.target === 'workflow'
  taskCenterOpen.value = true
  sidebarOpen.value = false
}
async function prepareCodingDraft(draft: TaskIntentDraft) {
  if (busy.value || pending.value || attachmentReading.value || draft.scope.workspaceId !== workspaceId.value || !workspaceId.value) {
    error.value = '请先切换到任务所属工作区，并等待上一次提交结束。'
    return
  }
  const files = draft.sources.map(({ name, content }) => ({ name, content }))
  try { assertAttachmentLimits(files) } catch (cause) { error.value = errorText(cause); return }
  // Keep this draft separate from whatever the user was writing in chat.
  const created = await app.createSession()
  if (!created || sessionId.value !== created || workspaceId.value !== draft.scope.workspaceId || error.value || prompt.value || attachments.value.length || pending.value) return
  taskCenterOpen.value = false
  taskIntentDraft.value = null
  navigateView('chat')
  prompt.value = draft.goal
  attachments.value = files
  await nextTick()
  intent.value?.prepareCoding()
  composerInput.value?.focus()
}
async function handleTaskIntentHandoff(handoff: TaskIntentHandoff) {
  if (!handoff?.draft || handoff.target !== handoff.draft.target) {
    error.value = '无法核对任务草稿的路线。请重新打开任务卡。'
    return
  }
  if (handoff.target === 'coding') {
    if (handoff.authorization?.isolatedWorktree === true) {
      await prepareCodingDraft(handoff.draft)
    } else {
      codingIntentPending.value = handoff.draft
      codingIntentConsent.value = false
    }
    return
  }
  if (handoff.target === 'document') {
    const targetWorkspaceId = handoff.draft.scope.workspaceId
    if (targetWorkspaceId && !bootstrap.value?.workspaces.some(item => item.id === targetWorkspaceId)) {
      referenceNotice.value = '文稿草稿所属工作区已不可用。请重新选择工作区后再打开。'
      return
    }
    if (targetWorkspaceId && targetWorkspaceId !== workspaceId.value) app.selectWorkspace(targetWorkspaceId)
    if (!workspaceId.value) await startGeneral()
    const selectedWorkspaceId = workspaceId.value
    if (!selectedWorkspaceId || !workspace.value || (targetWorkspaceId && selectedWorkspaceId !== targetWorkspaceId)) {
      referenceNotice.value = '无法打开文稿工作区。请确认工作区可用后重试。'
      return
    }
    if (!sessionId.value) {
      if (busy.value) {
        referenceNotice.value = '当前操作尚未完成。请稍后再打开文稿草稿。'
        return
      }
      // A document version is attributed to a workspace conversation. Creating
      // an empty conversation gives the editor a save target without submitting
      // the intent or making a model call.
      await app.createSession()
    }
    if (!sessionId.value || workspaceId.value !== selectedWorkspaceId) {
      referenceNotice.value = '对话未能就绪，文稿草稿仍未保存。请重试打开。'
      return
    }
    try {
      const id = `intent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const staged = stageTaskIntentDocument(handoff.draft, id, workspaceId.value, sessionId.value)
      documentIntentDraftId.value = staged.draftId
      documentSource.value = staged.sourceMessage ?? null
      documentAssetId.value = null
    } catch (cause) { error.value = errorText(cause); return }
    taskKind.value = 'conversation'
    taskCenterOpen.value = false
    taskIntentDraft.value = null
    navigateView('chat')
    openTool('documents')
    referenceNotice.value = handoff.draft.document ? '已打开完整复核报告草稿。编辑后请手动保存；不会自动写入文件。' : '已打开空白文稿草稿。请编辑内容并手动保存；不会自动调用模型或写入文件。'
    return
  }
  openIntentTaskCenter(handoff)
}
async function confirmCodingIntent() {
  if (!canConfirmCodingIntent.value) return
  codingIntentPending.value = null
  codingIntentConsent.value = false
  followsBottom.value = true
  undoPrompt.value = ''
  await app.submit('answer', 'isolatedCoding')
}
function showSearch() { searchOpen.value = true; sidebarOpen.value = false; void nextTick(() => document.querySelector<HTMLInputElement>('.command-search input')?.focus()) }
function showReferencePicker() { if (workspace.value && !pending.value && !busy.value && !attachmentReading.value) referencePickerOpen.value = true }
function taskModeChanged() {
  if (taskKind.value === 'analysis') recommendTool('files')
  else if (taskKind.value === 'coding') recommendTool('diff')
  else if (!inspectorPinned.value) { desktopInspectorOpen.value = false; toolsOpen.value = false }
}
async function showGeneralConversation() { sidebarOpen.value = false; navigateView('chat'); await startGeneral(); navigateView('chat'); await nextTick(); composerInput.value?.focus() }
function selectAssetFromSearch(asset: Asset) { searchOpen.value = false; navigateView('chat'); if (asset.documentId) openDocument(asset); else openTool('assets') }
function openDocument(asset: Asset) { documentAssetId.value = asset.id; documentSource.value = null; documentIntentDraftId.value = null; searchOpen.value = false; openTool('documents') }
async function saveReply(message: Message) {
  const source = detail.value?.messages.find(item => item.id === message.id && item.sessionId === sessionId.value && item.content === message.content)
  if (message.role !== 'assistant' || !source || turnById.value.get(message.turnId)?.status !== 'completed') return
  if (savingReply.value) return
  const previous = savedReplies.value.get(source.id)
  if (previous) { openDocument(previous); return }
  savingReply.value = source.id
  try {
    const saved = await saveReplyAsDocument(source.id)
    if (sessionId.value !== source.sessionId) return
    savedReplies.value.set(source.id, saved.asset)
    openDocument(saved.asset)
    referenceNotice.value = '已保存到成果，可在文稿中继续编辑。'
    await app.refresh()
  } catch (cause) { if (sessionId.value === source.sessionId) error.value = errorText(cause) }
  finally { savingReply.value = '' }
}
function handleDocumentDirty(dirtySessionId: string | null, dirty: boolean) {
  if (!dirtySessionId) return
  const next = new Set(dirtyDocuments.value)
  if (dirty) next.add(dirtySessionId)
  else next.delete(dirtySessionId)
  dirtyDocuments.value = next
}
function warnUnsaved(event: BeforeUnloadEvent) { if (dirtyDocuments.value.size) { event.preventDefault(); event.returnValue = '' } }
async function addDocumentReference(reference: Omit<DocumentReference, 'workspaceId'> & { workspaceId: string | null }) {
  const selectedWorkspace = workspaceId.value
  const selectedSession = sessionId.value
  if (selectedWorkspace !== reference.workspaceId || pending.value || busy.value || attachmentReading.value) return
  if (attachments.value.some(item => item.name === reference.name)) { referenceNotice.value = `「${reference.name}」已在本轮输入中。`; return }
  const epoch = ++attachmentEpoch
  attachmentReading.value = true; attachmentError.value = ''
  try {
    const bytes = new TextEncoder().encode(reference.content)
    const candidate = { name: reference.name, type: 'text/markdown', size: bytes.length, arrayBuffer: async () => bytes.buffer }
    if (attachments.value.length >= 4) throw new Error('每条消息最多附加 4 份资料，请移除部分文件后再试。')
    const textAttachments = attachments.value.filter((item): item is TextAttachment => !item.kind || item.kind === 'text')
    const validated = await readTextAttachments([candidate], textAttachments)
    // The preview is asynchronous. Never attach a snapshot to a different
    // conversation if the user switched while it was loading.
    if (epoch !== attachmentEpoch || workspaceId.value !== selectedWorkspace || sessionId.value !== selectedSession || pending.value || busy.value) return
    const snapshot: TextAttachment = validated.at(-1)!
    if (reference.assetId && reference.assetVersion !== undefined) {
      snapshot.assetId = reference.assetId
      snapshot.assetVersion = reference.assetVersion
    }
    const merged = [...attachments.value, snapshot]
    assertAttachmentLimits(merged)
    attachments.value = merged
    if (viewportWidth.value < 820) toolsOpen.value = false
    referenceNotice.value = `已引用「${reference.name}」的当前文本快照。`
    void nextTick(() => composerInput.value?.focus())
  } catch (cause) { if (epoch === attachmentEpoch) attachmentError.value = errorText(cause) }
  finally { if (epoch === attachmentEpoch) attachmentReading.value = false }
}
function removeAttachment(index: number) {
  const removed = attachments.value[index]
  attachments.value.splice(index, 1)
  if (removed && referenceNotice.value.includes(`「${removed.name}」`)) referenceNotice.value = ''
  previewAttachment.value = null
}
function documentSaved(asset: Asset) { referenceNotice.value = ''; documentAssetId.value = asset.id; documentSource.value = null; documentIntentDraftId.value = null; void app.refresh() }
function elapsedLabel(turn: Turn): string {
  const start = Date.parse(turn.startedAt ?? turn.createdAt)
  if (!Number.isFinite(start)) return ''
  const secs = Math.max(0, Math.floor((nowTick.value - start) / 1000))
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`
}
function engineCapabilityTag(engine: { capabilities: { fileWrite?: boolean; shellExec?: boolean; streamOutput?: boolean; projectRead?: boolean; maxContextChars?: number } } | undefined): string {
  if (!engine) return ''
  if (taskKind.value === 'analysis' && engine.capabilities.projectRead) return '只读项目分析 · 列目录、读取、搜索、查看差异'
  return [engine.capabilities.fileWrite ? '可写文件' : '不写文件', engine.capabilities.shellExec ? '可执行命令' : '不执行命令', engine.capabilities.streamOutput ? '流式输出' : '完成后输出'].join(' · ')
}
function navigateView(view: WorkbenchRoute['view'], capabilityId?: string) {
  mainView.value = view; capabilityDeepLink.value = capabilityId; toolsOpen.value = false
  const next = { view, workspaceId: workspaceId.value ?? undefined, capabilityId }
  const path = workbenchPath(next)
  if (`${window.location.pathname}${window.location.search}` !== path) window.history.pushState({}, '', path)
  route.value = next
}
function routeChanged() {
  toolsOpen.value = false; sidebarOpen.value = false
  route.value = parseWorkbenchRoute(window.location.pathname, window.location.search)
  mainView.value = route.value.view; capabilityDeepLink.value = route.value.capabilityId
  if (route.value.workspaceId && bootstrap.value?.workspaces.some(item => item.id === route.value.workspaceId) && workspaceId.value !== route.value.workspaceId) app.selectWorkspace(route.value.workspaceId)
}
function showMemoryPanel() { openTool('memory') }
async function addAttachments(files: File[]) {
  if ((pending.value && !needsAttachmentRecovery.value) || busy.value || attachmentReading.value) return
  const epoch = ++attachmentEpoch, selected = sessionId.value, selectedWorkspace = workspaceId.value; attachmentReading.value = true; attachmentError.value = ''
  try {
    const recovery = needsAttachmentRecovery.value
    const result = await readAttachments(files, recovery ? [] : attachments.value)
    if (epoch === attachmentEpoch && sessionId.value === selected && workspaceId.value === selectedWorkspace) {
      if (recovery) {
        if (!app.restoreMissingAttachments(result)) throw new Error(attachmentRecoveryError.value)
      } else {
        const merged = [...attachments.value, ...result]
        assertAttachmentLimits(merged)
        attachments.value = merged
      }
    }
  }
  catch (cause) { if (epoch === attachmentEpoch) attachmentError.value = errorText(cause) }
  finally { if (epoch === attachmentEpoch) attachmentReading.value = false; if (attachmentInput.value) attachmentInput.value.value = '' }
}
function dropped(event: DragEvent) { dragging.value = false; if (event.dataTransfer?.files.length) void addAttachments([...event.dataTransfer.files]) }
function appendBrowserPage(page: { title: string; url: string; text: string }) {
  if (pending.value || busy.value) return
  try { prompt.value = appendPageText(prompt.value, page); void nextTick(() => composerInput.value?.focus()) } catch (cause) { error.value = errorText(cause) }
}
async function cancelAll() {
  if (cancellingAll.value) return
  cancellingAll.value = true
  await app.run(async () => {
    const ids = Object.entries(sessionStates.value).filter(([, state]) => state === 'running' || state === 'queued').map(([id]) => id)
    const details = await Promise.all(ids.map(id => api<SessionDetail>(`/sessions/${encodeURIComponent(id)}`)))
    for (const data of details) for (const turn of data.turns.filter(item => item.status === 'running' || item.status === 'queued')) await api(`/turns/${encodeURIComponent(turn.id)}/cancel`, { method: 'POST' })
    await app.refresh()
  })
  cancellingAll.value = false
}
function openWorkspace(kind: 'general' | 'project' = 'general') { workspaceKind.value = kind; workspaceName.value = ''; workspacePath.value = ''; dialogError.value = ''; workspaceDialog.value = true }
async function pickWorkspaceDirectory() {
  if (!window.omnis?.pickDirectory) return
  try {
    const picked = await window.omnis.pickDirectory()
    if (!picked) return
    workspacePath.value = picked
    if (!workspaceName.value.trim()) {
      const base = picked.replace(/[\\/]+$/, '').split(/[\\/]/).pop()
      if (base) workspaceName.value = base
    }
  } catch (cause) { dialogError.value = errorText(cause) }
}
async function createWorkspace() {
  dialogBusy.value = true; dialogError.value = ''
  try { await app.createWorkspace(workspaceName.value, workspaceKind.value === 'project' ? workspacePath.value : undefined); navigateView('chat'); workspaceDialog.value = false; sidebarOpen.value = false }
  catch (cause) { dialogError.value = errorText(cause) }
  finally { dialogBusy.value = false }
}
function openWorkspaceRename(item: Workspace) {
  editingWorkspaceId.value = item.id; editingWorkspaceName.value = item.name; dialogError.value = ''; workspaceRenameDialog.value = true
}
async function saveWorkspaceRename() {
  if (!editingWorkspaceId.value) return
  dialogBusy.value = true; dialogError.value = ''
  try { await app.updateWorkspace(editingWorkspaceId.value, editingWorkspaceName.value); workspaceRenameDialog.value = false }
  catch (cause) { dialogError.value = errorText(cause) }
  finally { dialogBusy.value = false }
}
async function selectSession(id: string) { const epoch = ++scrollEpoch; sidebarOpen.value = false; searchOpen.value = false; taskCenterOpen.value = false; taskIntentDraft.value = null; goalEntry.value = false; queueOpen.value = false; followsBottom.value = true; const selecting = app.selectSession(id); navigateView('chat'); await selecting; if (epoch === scrollEpoch && sessionId.value === id) await scrollBottom() }
async function newSession(targetWorkspaceId?: string) {
  taskIntentDraft.value = null; goalEntry.value = false; taskCenterOpen.value = false
  if (targetWorkspaceId && targetWorkspaceId !== workspaceId.value) app.selectWorkspace(targetWorkspaceId)
  else if (!workspace.value) { await showGeneralConversation(); return }
  navigateView('chat'); sidebarOpen.value = false; queueOpen.value = false; await app.createSession(); await scrollBottom(); await nextTick(); composerInput.value?.focus()
}
function chooseWorkspace(id: string) {
  const hadReferences = attachments.value.length > 0
  app.selectWorkspace(id); navigateView(mainView.value === 'guide' ? 'chat' : mainView.value); sidebarOpen.value = false; queueOpen.value = false
  if (hadReferences) referenceNotice.value = '已切换工作区，本轮引用留在原对话中；新工作区不会附带原项目材料。'
}
function openRename(target?: Session) {
  const id = target?.id ?? detail.value?.session.id
  const title = target?.title ?? detail.value?.session.title
  if (!id || title === undefined) return
  renamingSessionId.value = id; sessionTitle.value = title; dialogError.value = ''; renameDialog.value = true
}
async function renameSession() {
  if (!renamingSessionId.value) return
  dialogBusy.value = true; dialogError.value = ''
  try { await app.updateSession({ title: sessionTitle.value.trim() }, renamingSessionId.value); renameDialog.value = false }
  catch (cause) { dialogError.value = errorText(cause) }
  finally { dialogBusy.value = false }
}
async function copyMessage(message: Message, text: string) {
  try { await navigator.clipboard.writeText(text); copiedMessage.value = message.id; setTimeout(() => { copiedMessage.value = null }, 1600) }
  catch { error.value = '无法自动复制，请选中消息文本手动复制。' }
}
function openMemory(message?: Message) {
  if (!sessionId.value) return
  memorySession.value = sessionId.value; memorySource.value = message?.id ?? null; memoryTitle.value = ''; memoryContent.value = message?.role === 'user' ? turnById.value.get(message.turnId)?.userPrompt ?? message.content : message?.content ?? ''; dialogError.value = ''; memoryDialog.value = true
}
async function saveMemory() {
  if (memoryTooLong.value) { dialogError.value = '请将笔记精简到 12,000 字以内。'; return }
  dialogBusy.value = true; dialogError.value = ''
  try {
    await api<Memory>('/memories', { method: 'POST', body: { sessionId: memorySession.value, title: memoryTitle.value.trim(), content: memoryContent.value.trim(), ...(memorySource.value ? { sourceMessageId: memorySource.value } : {}) } })
    memoryDialog.value = false; openTool('memory')
    await app.refresh()
  } catch (cause) { dialogError.value = errorText(cause) }
  finally { dialogBusy.value = false }
}
async function showSource(sourceSessionId: string, messageId: string | null) {
  const epoch = ++scrollEpoch
  toolsOpen.value = false; sidebarOpen.value = false; queueOpen.value = false; followsBottom.value = false
  if (sessionId.value !== sourceSessionId || !detail.value) { const selecting = app.selectSession(sourceSessionId); navigateView('chat'); await selecting }
  else navigateView('chat')
  if (epoch !== scrollEpoch || sessionId.value !== sourceSessionId) return
  if (messageId) {
    if (!await app.loadSource(messageId) || epoch !== scrollEpoch) return
    await nextTick()
    const message = document.getElementById(`message-${messageId}`)
    if (message) { message.scrollIntoView({ block: 'center' }); followsBottom.value = false; message.classList.add('highlighted'); setTimeout(() => message.classList.remove('highlighted'), 2400) }
  } else await scrollBottom()
}
async function pageHistory(direction: 'older' | 'newer') {
  if (historyLoading.value) return
  const epoch = ++scrollEpoch, selected = sessionId.value, area = scrollArea.value
  const previousTop = area?.scrollTop ?? 0, first = area?.querySelector<HTMLElement>('.message[id]')
  const anchorId = first?.id, anchorTop = first?.getBoundingClientRect().top ?? 0
  followsBottom.value = false
  if (!await app.loadHistory(direction) || epoch !== scrollEpoch || selected !== sessionId.value) return
  await nextTick()
  const anchor = anchorId ? document.getElementById(anchorId) : null
  if (area) area.scrollTop = direction === 'older' && anchor ? area.scrollTop + anchor.getBoundingClientRect().top - anchorTop : previousTop
}
async function latestMessages() {
  const epoch = ++scrollEpoch, selected = sessionId.value
  followsBottom.value = false
  if (detail.value?.history?.hasNewer && !await app.loadHistory('latest')) return false
  if (epoch !== scrollEpoch || selected !== sessionId.value) return false
  followsBottom.value = true; await scrollBottom()
  return true
}
async function turnAction(turn: Turn, action: 'cancel' | 'retry') {
  if (turnBusy.value || connection.value !== 'online') return
  if (turn.schedule && action === 'retry') { initialSchedules.value = true; showTasks(); return }
  turnBusy.value = turn.id
  await app.run(() => action === 'cancel' ? app.cancel(turn) : app.retry(turn))
  turnBusy.value = null
}
async function startWriting() {
  if (busy.value) return
  if (!workspace.value) await startGeneral()
  if (!workspace.value || error.value) return
  if (!sessionId.value) await newSession()
  if (!sessionId.value) return
  taskKind.value = 'conversation'
  openTool('documents')
  await nextTick()
  document.querySelector<HTMLInputElement>('.document-title-label input')?.select()
}
function editRequest(turn: Turn) {
  reusePrompt(turn.userPrompt ?? turn.prompt)
  if (turn.textAttachments?.length || turn.images?.length) referenceNotice.value = '已填入正文。编辑后请重新添加附件，或直接重试原任务。'
}
function reusePrompt(text: string) {
  if (pending.value || busy.value || prompt.value === text) return
  undoPrompt.value = prompt.value
  prompt.value = text
  void nextTick(() => composerInput.value?.focus())
}
async function send() {
  const selected = sessionId.value, epoch = scrollEpoch
  if (!canSubmit.value || preflight.value?.addFile() === false) return
  if (reviewing.value) {
    if (intent.value?.target !== 'coding' && (criteriaDraft.value || attachments.value.length !== intentSources.value.length)) {
      referenceNotice.value = '该计划只能带入目标和文本资料。请把额外要求写入目标，移除不支持的附件后继续。'
      return
    }
    try { intent.value?.openHandoff() } catch (cause) { error.value = errorText(cause) }
    return
  }
  followsBottom.value = true
  undoPrompt.value = ''
  await app.submit(intent.value?.target === 'document' ? 'document' : 'answer', !pending.value && intent.value?.analysis ? 'analysis' : undefined)
  if ((selected === sessionId.value || !selected) && epoch === scrollEpoch) await latestMessages()
}
function updateTurn(updated: Turn) {
  if (!detail.value) return
  detail.value = { ...detail.value, turns: detail.value.turns.map(turn => turn.id === updated.id ? updated : turn) }
}
async function scrollBottom() { await nextTick(); scrollArea.value?.scrollTo({ top: scrollArea.value.scrollHeight }) }
function handleScroll() { const target = scrollArea.value; if (target) followsBottom.value = target.scrollHeight - target.scrollTop - target.clientHeight < 90 }
function composerKey(event: KeyboardEvent) {
  if (event.isComposing) return
  const trigger = sendMode.value === 'enter'
    ? (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey)
    : (event.key === 'Enter' && (event.ctrlKey || event.metaKey))
  if (trigger) { event.preventDefault(); if (canSubmit.value) void send() }
}
function closeModal() { if (dialogBusy.value) return; settingsOpen.value = false; workspaceDialog.value = false; workspaceRenameDialog.value = false; renameDialog.value = false; memoryDialog.value = false; searchOpen.value = false; taskCenterOpen.value = false; taskIntentDraft.value = null; goalEntry.value = false; codingIntentPending.value = null; codingIntentConsent.value = false; referencePickerOpen.value = false }
function keyboard(event: KeyboardEvent) {
  if (event.key === 'Escape') { if (libraryOpen.value) return
    if (agentTurn.value && !modalOpen.value && !sidebarOpen.value) { closeAgents(); return }
    if (settingsOpen.value) {
      // Saving can remove the focused button, sending Escape to the page body.
      if (!event.isComposing && !event.defaultPrevented) {
        event.preventDefault()
        settingsDialog.value?.requestClose()
      }
      return
    }
    closeModal(); sidebarOpen.value = false; toolsOpen.value = false; return }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && authenticated.value && !modalOpen.value) {
    event.preventDefault(); showSearch(); return
  }
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'n' && authenticated.value && !modalOpen.value) {
    event.preventDefault(); void newSession(); return
  }
  if (event.key !== 'Tab' || !modalOpen.value) return
  const dialog = activeDialog()
  const targets = dialog ? dialogTargets(dialog) : []
  if (!targets.length) return
  if (!dialog?.contains(document.activeElement)) { event.preventDefault(); targets[0]?.focus(); return }
  if (event.shiftKey && document.activeElement === targets[0]) { event.preventDefault(); targets.at(-1)?.focus() }
  else if (!event.shiftKey && document.activeElement === targets.at(-1)) { event.preventDefault(); targets[0]?.focus() }
}
function resized() {
  viewportWidth.value = window.innerWidth
  wide.value = canEmbedPreview(viewportWidth.value)
  if (viewportWidth.value >= 820) sidebarOpen.value = false
}
function activeDialog() {
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].filter(item => item.getClientRects().length).at(-1)
}
function dialogTargets(dialog: HTMLElement) {
  return [...dialog.querySelectorAll<HTMLElement>('button, input, textarea, select, a[href], summary, [tabindex], [contenteditable="true"]')]
    .filter(element => {
      if (element.matches(':disabled') || element.tabIndex < 0 || element.closest('[inert]')) return false
      for (let parent = element.parentElement; parent && parent !== dialog; parent = parent.parentElement) {
        if (parent.matches('details:not([open])') && !parent.querySelector(':scope > summary')?.contains(element)) return false
      }
      return element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible'
    })
}
let focusObserver: MutationObserver | undefined
watch(modalOpen, async open => {
  focusObserver?.disconnect()
  if (!open) { await nextTick(); previousFocus?.focus(); return }
  previousFocus = document.activeElement as HTMLElement
  await nextTick()
  const focus = () => {
    const dialog = activeDialog()
    if (!dialog) return false
    const target = dialogTargets(dialog)[0]
    if (!target) return false
    if (!dialog.contains(document.activeElement)) target.focus()
    return true
  }
  if (modalOpen.value && !focus()) {
    focusObserver = new MutationObserver(() => { if (focus()) focusObserver?.disconnect() })
    focusObserver.observe(document.body, { subtree: true, childList: true })
  }
})
watch(() => [detail.value?.messages.length, detail.value?.messages.at(-1)?.content.length], () => { if (followsBottom.value && !historyLoading.value && !detail.value?.history?.hasNewer) void scrollBottom() })
watch(streamingDrafts, () => { if (followsBottom.value && !detail.value?.history?.hasNewer) void scrollBottom() })
watch(mainView, (view, previous) => {
  if (view === 'capabilities') visitedForge.value = true
  if (previous === 'guide' && view === 'chat' && followsBottom.value && !detail.value?.history?.hasNewer) void scrollBottom()
})
watch([workspaceId, sessionId], () => { undoPrompt.value = ''; savedReplies.value.clear(); attachmentEpoch++; attachmentReading.value = false; attachmentError.value = ''; dragging.value = false; memoryDialog.value = false; renameDialog.value = false; referencePickerOpen.value = false; codingIntentPending.value = null; codingIntentConsent.value = false; traces.value = []; documentSource.value = null; documentAssetId.value = null; referenceNotice.value = ''; previewAttachment.value = null; composerOptionsOpen.value = false })
watch(() => [workspaceId.value, sessionId.value, revision.value], async () => {
  const epoch = ++traceEpoch, selected = sessionId.value, project = workspaceId.value
  if (!selected || !project) { traces.value = []; return }
  void api<Asset[]>(`/assets?workspaceId=${encodeURIComponent(project)}`).then(assets => {
    if (epoch !== traceEpoch) return
    const byMessage = new Map<string, Asset>()
    for (const item of assets) {
      if (!item.documentId || item.workspaceId !== project || item.sessionId !== selected || !item.sourceMessageId || item.version !== 1 || item.status !== 'available') continue
      if (!byMessage.has(item.sourceMessageId)) byMessage.set(item.sourceMessageId, item)
    }
    savedReplies.value = byMessage
  }).catch(() => { /* If unavailable, the save action remains idempotent. */ })
  try { const data = await api<EvolutionOverview>(`/evolution?workspaceId=${encodeURIComponent(project)}`); if (epoch === traceEpoch) traces.value = data.traces.filter(trace => trace.sessionId === selected) } catch { /* Trace data is optional; do not invent missing steps. */ }
})
// Apply deep links only on initial load. Live refreshes must never undo a user's selection.
watch(bootstrap, (data, previous) => {
  if (!data || previous) return
  const target = data.workspaces.find(item => item.id === route.value.workspaceId)
  if (target && target.id !== workspaceId.value) app.selectWorkspace(target.id)
  if (mainView.value === 'capabilities' || sessionId.value) return
  let last: string | null = null
  try { last = window.sessionStorage.getItem('omnis.lastSelection') } catch { /* unavailable */ }
  if (last?.startsWith('workspace:')) {
    const id = last.slice('workspace:'.length)
    if (!target && data.workspaces.some(item => item.id === id) && id !== workspaceId.value) app.selectWorkspace(id)
    return
  }
  const eligible = data.sessions.filter(item => !target || item.workspaceId === target.id)
  if (mainView.value === 'guide') {
    // The workbench restores the workspace draft first. Keep it separate from the last conversation.
    const prior = eligible.find(item => item.id === last)
    if (prior) void app.selectSession(prior.id)
    return
  }
  const active = eligible.filter(item => !item.archived)
  const selected = active.find(item => item.id === last) ?? active[0]
  if (selected && !prompt.value && !attachments.value.length) void app.selectSession(selected.id)
})
watch([workspaceId, sessionId], ([project, id]) => {
  if (!authenticated.value || !bootstrap.value) return
  try { window.sessionStorage.setItem('omnis.lastSelection', id ?? 'workspace:' + (project ?? 'general')) } catch { /* unavailable */ }
})
window.addEventListener('resize', resized); window.addEventListener('keydown', keyboard); window.addEventListener('popstate', routeChanged); window.addEventListener('beforeunload', warnUnsaved)
onBeforeUnmount(() => { focusObserver?.disconnect(); traceEpoch++; attachmentEpoch++; window.removeEventListener('resize', resized); window.removeEventListener('keydown', keyboard); window.removeEventListener('popstate', routeChanged); window.removeEventListener('beforeunload', warnUnsaved); if (clockTimer) clearInterval(clockTimer) })
</script>

<template>
  <div v-if="!authenticated" class="connection-page">
    <div class="connection-brand"><span class="brand-mark"><Circle :size="19" stroke-width="2.6" /><i /></span><strong>OmnisAgent</strong></div>
    <main class="connection-card">
      <div class="eyebrow">LOCAL-FIRST WORKSPACE</div><h1>连接你的 Windows 工作台</h1><p class="connection-description">在桌面或局域网设备继续项目任务、查看实时变更并沉淀可复用能力。</p>
      <div v-if="!initialized" class="connection-wait"><LoaderCircle :size="18" class="spin" />正在连接工作台…</div>
      <div v-else-if="connection === 'offline'" class="offline-card"><WifiOff :size="22" /><h2>暂时无法连接 Windows 主机</h2><p>请确认主机已开机、OmnisAgent 服务正在运行，并且当前设备可以访问主机网络。主机关机时不会执行任务；仅网络中断时，主机上的任务可能仍在继续。</p><button class="button primary" @click="app.initialize">重新连接</button></div>
      <form v-else class="login-form" @submit.prevent="app.login(loginToken)"><label for="pair-token">配对令牌</label><input id="pair-token" v-model="loginToken" type="password" autocomplete="off" placeholder="输入主机上的访问令牌" required spellcheck="false" /><p class="muted small">在 Windows 桌面端“设置 → 连接与手机访问”中显示令牌，也可从主机数据目录的 <code>access-token</code> 文件读取。</p><p v-if="error" class="inline-error" role="alert">{{ error }}</p><button class="button primary login-submit" type="submit" :disabled="busy"><LoaderCircle v-if="busy" :size="16" class="spin" /><span>{{ busy ? '正在配对…' : '连接工作台' }}</span><ArrowUpRight v-if="!busy" :size="16" /></button></form>
      <div class="connection-foot"><span class="status-dot" :class="connection" /><span>Windows 本机执行 · HttpOnly Cookie 安全配对</span></div>
    </main><p class="connection-bottom">项目文件、对话与队列持久化保存在你的 Windows 主机。</p>
  </div>
  <div v-else class="workbench" :class="{ 'forge-open': mainView === 'capabilities', 'sidebar-collapsed': sidebarCollapsed || compactNavigation, 'side-by-side': sideBySide, 'inspector-collapsed': mainView === 'guide' || (wide && !desktopInspectorOpen && !agentTurn && mainView === 'chat') }">
    <button v-if="sidebarOpen || ((toolsOpen || agentTurn) && viewportWidth < 820)" class="drawer-backdrop" aria-label="关闭侧栏" @click="agentTurn && !sidebarOpen ? closeAgents() : (sidebarOpen = toolsOpen = false)" />
    <aside v-if="notices.length" class="daily-notice" role="status">
      <span>{{ notices[0].text }}</span>
      <button v-if="notices[0].sessionId" type="button" class="text-button" @click="selectSession(notices.shift()!.sessionId!)">查看对话</button>
      <button type="button" class="text-button" aria-label="关闭提醒" @click="notices.shift()"><X :size="15" /></button>
    </aside>
    <WorkbenchSidebar :notice-count="bootstrap?.goalNotices?.filter(item => item.workspaceId === workspaceId).length" @goal="showGoals" :workspaces="bootstrap?.workspaces || []" :sessions="allSessions" :engines="engines" :states="sessionStates" :workspace-id="workspaceId" :session-id="sessionId" :archived="archived" :open="sidebarOpen" :busy="busy" :connected="connection" :connection-label="connectionLabel" :capabilities-open="mainView === 'capabilities'" :guide-open="mainView === 'guide'" :running="bootstrap?.stats.running || 0" :queued="bootstrap?.stats.queued || 0" :settings-available="!!bootstrap" @new-session="newSession" @general="showGeneralConversation" @search="showSearch" @tasks="showTasks" @library="sidebarOpen = false; libraryOpen = true" @artifacts="showArtifacts" @workspace="chooseWorkspace" @select="selectSession" @rename="openRename" @archive="session => app.run(() => app.updateSession({ archived: !session.archived }, session.id))" @rename-workspace="openWorkspaceRename" @add-workspace="openWorkspace()" @toggle-archive="archived = !archived" @capabilities="navigateView('capabilities'); sidebarOpen = false" @guide="navigateView('guide'); sidebarOpen = false" @settings="settingsOpen = true; sidebarOpen = false" @close="sidebarOpen = false" @collapse="sidebarCollapsed = true" />

    <main class="conversation">
      <header class="conversation-header">
        <div class="conversation-heading">
          <button class="icon-button mobile-only" aria-label="打开导航" @click="sidebarOpen = true"><Menu :size="19" /></button>
          <button v-if="sidebarCollapsed || compactNavigation" class="icon-button desktop-only" aria-label="展开导航" @click="expandNavigation"><PanelLeftOpen :size="18" /></button>
          <div class="heading-copy">
            <div class="breadcrumb">
              <span>{{ workspace?.name || '工作台' }}</span>
              <ChevronRight :size="12" />
              <span v-if="mainView === 'capabilities'">能力工坊</span>
              <span v-else-if="mainView === 'guide'">使用指南</span>
              <button v-else-if="detail" class="editable-title" title="编辑对话标题" @click="openRename()">{{ detail.session.title }}</button>
              <span v-else>新对话</span>
            </div>
          </div>
        </div>
        <div class="header-actions">
          <nav v-if="mainView !== 'chat' || (sidebarCollapsed && !sideBySide && viewportWidth >= 820)" class="view-pill" aria-label="工作台视图">
            <button :class="{ active: mainView === 'chat' }" :aria-pressed="mainView === 'chat'" @click="navigateView('chat')">对话</button>
            <button :class="{ active: mainView === 'capabilities' }" :aria-pressed="mainView === 'capabilities'" @click="navigateView('capabilities')">能力</button>
          </nav>
          <button v-if="globalActiveCount" class="header-chip global-active" :title="`全局运行 ${bootstrap?.stats.running} · 排队 ${bootstrap?.stats.queued}`" @click="showTasks"><span class="session-dot running" />{{ globalActiveCount }} 项活动任务</button>
          <template v-if="detail && mainView === 'chat'">
            <button class="header-chip" :class="{ active: queueOpen }" @click="queueOpen = !queueOpen" :title="`输入 ${usage.inputTokens ?? '未知'} · 输出 ${usage.outputTokens ?? '未知'} · 缓存 ${usage.cachedTokens ?? '未知'} tokens · 费用 ${formatCost(usage.costUsd)}`">
              <ListTodo :size="14" />
              <span>任务 {{ detail.turns.length }}</span>
              <span v-if="activeTurns.length" class="chip-live">{{ activeTurns.filter(t => t.status === 'running').length }} 运行</span>
            </button>
            <button class="icon-button" aria-label="重命名对话" title="重命名对话" @click="openRename()"><Pencil :size="15" /></button>
            <button class="icon-button" :aria-label="detail.session.archived ? '恢复对话' : '归档对话'" :title="detail.session.archived ? '恢复对话' : '归档对话'" @click="app.run(() => app.updateSession({ archived: !detail!.session.archived }))">
              <RotateCcw v-if="detail.session.archived" :size="15" /><Archive v-else :size="15" />
            </button>
          </template>
          <button v-if="mainView === 'chat'" class="icon-button" :class="{ active: wide ? desktopInspectorOpen : toolsOpen }" aria-label="切换项目工具面板" title="项目工具面板" @click="toggleInspector">
            <PanelRightClose v-if="wide ? desktopInspectorOpen : toolsOpen" :size="17" />
            <PanelRightOpen v-else :size="17" />
          </button>
        </div>
      </header>

      <div v-if="connection !== 'online'" class="connection-banner" :class="{ offline: connection === 'offline' }" role="status"><WifiOff v-if="connection === 'offline'" :size="15" /><LoaderCircle v-else :size="15" class="spin" /><span>{{ connection === 'offline' ? '无法连接 Windows 主机，当前显示上次读取的内容。主机关机时不会执行任务；网络中断时状态暂不可知。' : '正在恢复与主机的连接，将自动同步任务状态。' }}</span><button class="text-button" @click="app.initialize">重连</button></div>
      <div v-if="error" class="error-banner" role="alert"><span>{{ error }}</span><button class="icon-button tiny" aria-label="关闭错误提示" @click="error = ''"><X :size="14" /></button></div>

      <ForgePanel v-if="visitedForge" v-show="mainView === 'capabilities'" :key="workspaceId || 'general'" :workspace="workspace" :revision="revision" :engines="engines" :initial-capability-id="capabilityDeepLink" @source="selectSession" @select="navigateView('capabilities', $event)" />
      <HelpGuide v-if="mainView === 'guide'" :online="connection === 'online'" :busy="busy" :available="!!bootstrap"
        :chat-ready="engines.some(engine => !taskKindBlocker(engine, 'conversation'))" :workspace-name="workspace?.name"
        @back="navigateView('chat')" @general="showGeneralConversation" @tasks="showTasks" @library="libraryOpen = true"
        @artifacts="showArtifacts" @capabilities="navigateView('capabilities')" @settings="settingsOpen = true"
        @workspace="openWorkspace('project')" @search="showSearch" />
      <!-- Keep unsent preflight fields and the reading position while consulting the guide. -->
      <div v-show="mainView === 'chat'" class="chat-content">
      <div v-if="loadingSession" class="center-loading"><LoaderCircle :size="20" class="spin" /><span>正在读取对话…</span></div>
      <template v-else-if="detail">
        <div v-if="queueOpen" class="queue-panel">
          <div class="queue-panel-head">
            <span>任务队列 · {{ detail.turns.length }} 项</span>
            <span class="usage-summary" :title="`输入 ${usage.inputTokens ?? '未知'} · 输出 ${usage.outputTokens ?? '未知'} · 缓存 ${usage.cachedTokens ?? '未知'} tokens`">费用 {{ formatCost(usage.costUsd) }} <CircleHelp :size="12" /></span>
          </div>
          <div v-if="!detail.turns.length" class="queue-empty">提交第一项任务后，执行状态会显示在这里。</div>
          <article v-for="(turn, index) in detail.turns" :key="turn.id" class="turn-row">
            <span class="turn-index">{{ String(index + 1).padStart(2, '0') }}</span>
            <div class="turn-copy">
              <div class="row"><span class="status-pill" :class="turn.status"><LoaderCircle v-if="turn.status === 'running'" :size="11" class="spin" />{{ statusLabels[turn.status] }}</span><small>{{ engines.find(e => e.id === turn.engineId)?.name || turn.engineId }}<template v-if="turn.nativeSession"> · 原生{{ turn.nativeSession.resumed ? '会话已续接' : '新会话' }} · {{ turn.nativeSession.model || '本机默认模型' }}</template></small></div>
              <p>{{ requestSummary(turn) }}</p>
              <TurnError v-if="turn.error" :turn="turn" />
              <small class="muted">{{ formatTime(turn.createdAt) }} · 费用 {{ formatCost(turn.usage.costUsd) }}</small><NativeSessionStatus :turn="turn" />
            </div>
            <button v-if="['queued', 'running'].includes(turn.status)" class="button compact" :disabled="turnBusy === turn.id" @click="turnAction(turn, 'cancel')"><Square :size="11" />取消</button>
            <button v-else-if="['failed', 'interrupted', 'cancelled'].includes(turn.status)" class="button compact" :disabled="turnBusy === turn.id" @click="turnAction(turn, 'retry')"><RotateCcw :size="11" />{{ turn.schedule ? '查看计划' : '重试' }}</button>
          </article>
        </div>

        <div ref="scrollArea" class="message-scroll" @scroll.passive="handleScroll">
          <div v-if="detail.history?.hasOlder || historyLoading || historyError" class="history-navigation">
            <button v-if="detail.history?.hasOlder" class="button compact" :disabled="historyLoading" @click="pageHistory('older')"><ArrowUp :size="13" />加载更早消息</button>
            <span v-if="historyLoading" role="status"><LoaderCircle :size="13" class="spin" />正在加载消息…</span>
            <p v-if="historyError" class="inline-error" role="alert">{{ historyError }}</p>
          </div>
          <div v-if="!detail.messages.length" class="conversation-empty">
            <div class="empty-emblem"><span class="welcome-orbit"><Circle :size="34" stroke-width="1.4" /><i /></span></div>
            <h2>今天想推进什么？</h2>
            <p>写下任务或问题，发送后进入当前队列。</p>
            <div class="engine-hint">{{ selectedEngine ? selectedEngine.name + ' · ' + engineStatusLabel(selectedEngine) : '选择执行引擎' }}</div>
            <div class="starter-chips">
              <button v-for="starter in starterPrompts" :key="starter.label" class="starter-chip" :aria-label="starter.prompt" :title="starter.prompt" @click="reusePrompt(starter.prompt)"><Sparkles :size="13" /><span>{{ starter.label }}</span></button>
            </div>
          </div>

          <div v-else class="messages">
            <article v-for="{ message, text, files, images, hasFiles } in displayedMessages" :id="`message-${message.id}`" :key="message.id" class="message" :class="`role-${message.role}`">
              <div v-if="message.role !== 'user'" class="message-avatar">
                <Terminal v-if="message.role === 'tool' || message.role === 'system'" :size="14" />
                <span v-else class="assistant-symbol"><Circle :size="14" stroke-width="2.5" /></span>
              </div>
              <div class="message-main">
                <header v-if="message.role !== 'user'" class="message-header">
                  <strong>{{ roleLabels[message.role] }}</strong>
                  <span v-if="message.role === 'assistant'" class="message-engine">{{ engines.find(e => e.id === turnById.get(message.turnId)?.engineId)?.name || turnById.get(message.turnId)?.engineId }}</span>
                  <NativeSessionStatus v-if="message.role === 'assistant'" :turn="turnById.get(message.turnId)" />
                  <time>{{ formatTime(message.createdAt) }}</time>
                </header>
                <MessageBody :content="text" />
                <details v-for="(file, i) in files" :key="'text-'+i" class="sent-attachment">
                  <summary><FileText :size="13" />{{ file.name }}</summary>
                  <pre tabindex="0">{{ file.content }}</pre>
                </details>
                <details v-for="(file, i) in images" :key="'image-'+i" class="sent-attachment">
                  <summary><Image :size="13" />{{ file.name }}</summary>
                  <img loading="lazy" :src="`data:${file.mimeType};base64,${file.data}`" :alt="file.name" />
                </details>
                <TurnTrace v-if="message.role === 'assistant' && traceByTurn.get(message.turnId)" :steps="traceByTurn.get(message.turnId)!.steps" :capture="traceByTurn.get(message.turnId)!.capture" />
                <button v-if="collaborationMessageIds.has(message.id) && agentTurn?.id === message.turnId" class="agent-return" @click="closeAgents"><PanelRightClose :size="15" />收回子智能体</button>
                <CollaborationPanel v-else-if="collaborationMessageIds.has(message.id)" @dock="showAgents(message.turnId)" :turn="turnById.get(message.turnId)!" :detail="collaborationDetails[message.turnId]" :loading="collaborationLoading[message.turnId]" :error="collaborationErrors[message.turnId]" :busy="turnBusy === message.turnId" @cancel="turnAction(turnById.get(message.turnId)!, 'cancel')" @retry="turnAction(turnById.get(message.turnId)!, 'retry')" @refresh="app.refreshCollaboration(message.turnId)" />
                <TurnAcceptance v-if="acceptanceMessageIds.has(message.id)" :key="message.turnId" :turn="turnById.get(message.turnId)!" :online="connection === 'online'" @updated="updateTurn" />
                <div class="message-actions">
                  <span v-if="message.role === 'user'" class="user-msg-time">{{ formatTime(message.createdAt) }}</span>
                  <button :aria-label="copiedMessage === message.id ? '已复制消息' : '复制消息'" :title="hasFiles ? '复制正文，不包含附件' : undefined" @click="copyMessage(message, text)"><Check v-if="copiedMessage === message.id" :size="12" /><Clipboard v-else :size="12" />{{ copiedMessage === message.id ? '已复制' : '复制' }}</button>
                  <button v-if="message.role === 'user'" :title="hasFiles ? '只填入正文，保留输入框当前附件' : undefined" @click="reusePrompt(text)"><CornerDownLeft :size="12" />{{ hasFiles ? '只填入正文' : '填入输入框' }}</button>
                  <button v-if="message.role === 'assistant' && turnById.get(message.turnId)?.status === 'completed'" class="save-document-action" :disabled="!!savingReply" @click="saveReply(message)"><Pencil :size="12" />{{ savedReplies.has(message.id) ? '打开成果' : savingReply === message.id ? '保存中…' : '保存为成果' }}</button>
                  <button @click="openMemory(message)"><BookOpen :size="12" />存为记忆</button>
                </div>
              </div>
              <div v-if="message.role === 'user'" class="message-avatar"><UserRound :size="14" /></div>
            </article>
          </div>

          <div v-if="detachedCollaborations.length" class="collaboration-detached">
            <article v-for="turn in detachedCollaborations" :key="turn.id"><p class="collaboration-parent-prompt">{{ requestSummary(turn) }}</p>
              <button v-if="agentTurn?.id === turn.id" class="agent-return" @click="closeAgents"><PanelRightClose :size="15" />收回子智能体</button>
              <CollaborationPanel v-else @dock="showAgents(turn.id)" :turn="turn" :detail="collaborationDetails[turn.id]" :loading="collaborationLoading[turn.id]" :error="collaborationErrors[turn.id]" :busy="turnBusy === turn.id" @cancel="turnAction(turn, 'cancel')" @retry="turnAction(turn, 'retry')" @refresh="app.refreshCollaboration(turn.id)" /></article>
          </div>

          <div v-if="detail.history?.hasNewer" class="history-navigation history-forward">
            <span>正在查看历史消息</span>
            <button class="button compact" :disabled="historyLoading" @click="pageHistory('newer')">加载后续消息<ArrowDown :size="13" /></button>
            <button class="button compact primary-soft" :disabled="historyLoading" @click="latestMessages">返回最新</button>
          </div>

          <div v-if="activeTurns.length" class="live-run-card">
            <div v-for="turn in activeTurns" :key="turn.id" class="live-turn-item">
              <div class="live-turn-head">
                <LoaderCircle v-if="turn.status === 'running' && connection === 'online'" :size="15" class="spin live-icon" />
                <WifiOff v-else-if="connection !== 'online'" :size="15" class="live-icon warn" />
                <ListTodo v-else :size="15" class="live-icon" />
                <div class="live-turn-meta">
                  <strong>{{ turn.status === 'running' ? '正在执行任务' : '排队等待执行' }}</strong>
                  <span>{{ engines.find(e => e.id === turn.engineId)?.name || turn.engineId }}<template v-if="turn.status === 'running'"> · {{ elapsedLabel(turn) }}</template></span>
                </div>
                <button class="button compact danger-ghost" :disabled="turnBusy === turn.id" @click="turnAction(turn, 'cancel')"><Square :size="11" />停止</button>
              </div>
              <NativeSessionStatus :turn="turn" />
              <p v-if="connection !== 'online'" class="live-subnote">{{ activity.text }}</p>
              <TurnTrace :steps="turnProgress[turn.id] || traceByTurn.get(turn.id)?.steps || []" live />
              <div v-if="streamingDrafts[turn.id]" class="streaming-draft"><span class="mini-tag">正在输出</span><MessageBody :content="streamingDrafts[turn.id]!" /></div>
            </div>
          </div>

          <div v-if="attentionTurn && !queueOpen" :key="attentionTurn.id" class="attention-card">
            <div class="attention-row">
              <div class="attention-copy">
                <strong><Activity :size="15" aria-hidden="true" />{{ statusLabels[attentionTurn.status] }} · {{ engines.find(e => e.id === attentionTurn?.engineId)?.name || attentionTurn.engineId }}</strong>
                <TurnError :turn="attentionTurn" />
              </div>
              <div class="attention-actions">
                <button v-if="canSwitchFailedChat && apiAvailable" class="button compact" @click="switchFailedChatToApi">改用 API 模型</button>
                <button v-else-if="(canSwitchFailedChat && !apiAvailable) || attentionTurn.engineId === 'openai'" class="button compact" @click="settingsOpen = true">模型设置</button>
                <button v-if="canEditFailed" class="button compact" @click="editRequest(attentionTurn)">编辑</button>
                <button class="button compact primary-soft" :disabled="!!turnBusy || connection !== 'online'" @click="turnAction(attentionTurn, 'retry')"><RotateCcw :size="11" />{{ attentionTurn.schedule ? '查看计划' : '重试' }}</button>
              </div>
            </div>
          </div>
        </div>

      </template>

      <div v-else class="welcome-scroll unified-welcome">
        <section class="welcome">
          <span class="welcome-orbit"><Circle :size="34" stroke-width="1.4" /><i /></span>
          <h2>{{ workspace ? `在 ${workspace.name} 中开始` : '今天想完成什么？' }}</h2>
          <p>写下任务，或连接本地项目。<button class="text-button welcome-guide" @click="navigateView('guide')"><BookOpen :size="14" />查看使用指南</button></p>
          <div class="starter-grid">
            <button @click="startWriting"><Pencil :size="18" /><strong>写文稿</strong></button>
            <button @click="reusePrompt('帮我分析这些资料，提炼关键结论和下一步行动：')"><BookOpen :size="18" /><strong>分析资料</strong></button>
            <button @click="workspace ? reusePrompt('梳理这个项目的结构、当前状态和接下来值得推进的事情。') : openWorkspace('project')"><FolderGit2 :size="18" /><strong>梳理项目</strong></button>
          </div>
          <div class="welcome-secondary-actions"><button class="text-button" @click="showGeneralConversation">通用对话 <ArrowUpRight :size="13" /></button><button class="text-button" @click="openWorkspace('project')"><FolderPlus :size="14" />连接项目</button></div>
        </section>
      </div>
        <div v-if="!loadingSession" class="composer-wrap" :class="{ 'starter-composer': !detail || !detail.messages.length }">
          <div v-if="activeTurns.length" class="task-status-bar" role="status">{{ activity.text }}</div>
          <button v-if="!followsBottom || detail?.history?.hasNewer" class="scroll-bottom" aria-label="滚动到最新消息" :disabled="historyLoading" @click="latestMessages"><ArrowDown :size="14" />最新消息</button>
          <div v-if="pending" class="pending-notice"><span>上次提交尚未确认。重试仅核对原任务（{{ pending.engineId }} · {{ taskKindLabels[pending.taskKind || 'conversation'] }}），沿用同一请求编号。</span><button class="text-button" @click="app.refresh">核对状态</button></div>
          <form class="composer" :class="{ dragging }" @submit.prevent="send" @dragover.prevent="dragging = true" @dragleave.self="dragging = false" @drop.prevent="dropped">
            <div class="composer-content">
            <TaskIntentComposer ref="intent" :goal="prompt" v-model:mode="intentMode" :workspace-id="workspaceId" :workspace-name="workspace?.name || '通用空间'" :session-id="sessionId" :task-kind="taskKind" :engine-id="engineId" :engine-name="selectedEngine?.name || ''" :sources="intentSources" :can-analyze="!!workspace && !!selectedEngine?.capabilities.projectRead && !autoDelegate && !collaboration && !localAction && !attachments.some(item => item.kind === 'image')" :coding-available="codingCollaborationAvailable" :disabled="!!pending || busy || attachmentReading" @handoff="handleTaskIntentHandoff" @overrides="composerOptionsOpen = true">
              <template #mode-actions><button type="button" class="text-button composer-usage-link" aria-label="查看用量与产物" title="查看用量与产物" @click="openTool('assets')"><Activity :size="13" /></button></template>
              <template #goal><textarea ref="composerInput" v-model="prompt" :disabled="!!pending || busy" :placeholder="activeTurns.length ? '补充下一项任务，将按顺序加入队列…' : '描述你的任务，或提出一个问题…'" aria-label="任务内容" rows="2" maxlength="32768" @keydown="composerKey" /></template>
              <template #preflight>
                <TaskPreflight v-show="!!criteriaDraft || !!prompt.trim() && !reviewing" :key="sessionId || workspaceId || 'general'" ref="preflight"
                  :workspace="workspace" :engine="selectedEngine" :task-kind="effectiveKind" :attachments="attachments"
                  :disabled="!!pending || busy" :draft="criteriaDraft" :suggestion="criteriaSuggestion" @update:draft="app.setCriteriaDraft"
                  :approved-mcp-names="bootstrap?.approvedMcpNames" :collaboration="collaboration" :auto-delegate="autoDelegate"
                  :collaboration-summary="collaborationSummary" :delegates="automaticTools" />
              </template>
            </TaskIntentComposer>
            <div v-if="composerOptionsOpen" ref="composerOptions" class="composer-options-panel">
            <header><span><Wrench :size="14" />任务设置</span><button type="button" class="icon-button tiny" aria-label="关闭任务设置" @click="composerOptionsOpen = false"><X :size="13" /></button></header>
            <div class="composer-primary-tool"><span>主工具：{{ selectedEngine?.name || '未选择' }} · {{ selectedModel || (engineId === 'openai' ? '连接默认模型' : '本机默认模型') }}</span><button type="button" class="text-button" @click="settingsOpen = true">工具与模型设置</button></div>
            <label v-if="taskKind !== 'diagnostic'" class="collaboration-toggle automatic-delegation-toggle"><input v-model="autoDelegate" type="checkbox" aria-label="启用自动协作" :disabled="!!pending || busy || (!autoDelegate && !autoDelegationAvailable)" /><span><strong>启用自动协作</strong><small>主工具决定是否委派独立文本子任务并负责最终结果。子任务不读取原始会话、不操作项目；额外调用可能增加费用。与手工协作互斥。</small></span></label>
            <p v-if="taskKind !== 'diagnostic'" class="composer-options-note">{{ autoDelegate ? '可用委派：' + automaticTools + ' · ' + collaborationLimit + ' · ' + automaticBudget : autoDelegationError || '默认关闭，发送前请主动选择。' }}<button v-if="autoDelegationError" type="button" class="text-button" @click="settingsOpen = true">设置允许名单</button></p>
            <label v-if="taskKind === 'coding'" class="collaboration-toggle"><input v-model="collaboration" type="checkbox" aria-label="启用协作编码" :disabled="!!pending || busy || (!collaboration && !codingCollaborationAvailable)" /><span><strong>启用协作编码</strong><small>需要干净且已提交的 Git 根目录。Codex 在独立工作树中编码，合入新集成分支，不会自动切换原分支。额外模型调用会增加费用与等待时间。{{ collaboration && !codingCollaborationAvailable ? ` ${codingCollaborationError}` : '' }}</small></span></label>
            <div v-if="taskKind === 'analysis'" class="collaboration-options">
              <label class="collaboration-toggle"><input v-model="collaboration" type="checkbox" aria-label="启用协作分析" :disabled="!!pending || busy" /><span><strong>启用协作分析</strong><small>先规划，再由子分析汇总答案，{{ collaborationLimit }}；可单独选择子分析引擎和模型，额外调用可能产生费用。</small></span></label>
              <div v-if="collaboration" class="collaboration-routing">
                <label>子分析引擎<select v-model="childEngineId" aria-label="子分析引擎" :disabled="!!pending || busy"><option value="">继承主任务引擎</option><option v-for="engine in analysisChildEngines" :key="engine.id" :value="engine.id">{{ engine.name }}</option></select></label>
                <label>子分析模型（可选）<input v-model="childModel" aria-label="子分析模型（可选）" :list="collaborationModels.length ? 'collaboration-model-options' : undefined" maxlength="128" placeholder="使用默认配置" :disabled="!!pending || busy" /><datalist id="collaboration-model-options"><option v-for="model in collaborationModels" :key="model" :value="model" /></datalist></label>
                <small class="collaboration-route-note">默认沿用主引擎。API 子分析优先使用设置中的子分析模型，未配置时使用连接默认模型。</small>
                <label class="nested-analysis-toggle"><input v-model="nestedAnalysis" type="checkbox" aria-label="允许子分析继续追问" :disabled="!!pending || busy" /><span><strong>允许子分析继续追问</strong><small>每个直接子分析最多再发起 1 次只读追问，会产生额外模型调用。</small></span></label>
              </div>
            </div>
            <p v-if="taskKind !== 'coding' && taskKind !== 'analysis'" class="composer-options-note">{{ executionScope }}。</p>
            <div class="composer-options-footer"><span>发送快捷键</span><button type="button" class="button compact" @click="toggleSendMode">{{ sendMode === 'enter' ? 'Enter 发送' : 'Ctrl+Enter 发送' }}<ChevronDown :size="12" /></button></div>
            </div>
            <div v-if="attachments.length" class="attachment-list"><div v-for="(attachment, index) in attachments" :key="index" class="attachment-chip"><button type="button" class="attachment-preview-trigger" :aria-label="`预览附件 ${attachment.name}`" :aria-pressed="attachmentPreview === attachment" @click="previewAttachment = attachmentPreview === attachment ? null : attachment"><Image v-if="attachment.kind === 'image'" :size="13" /><FileText v-else-if="attachment.kind === 'document'" :size="13" /><FileCode2 v-else :size="13" /><span :title="attachment.name">{{ attachment.name }}<template v-if="'assetVersion' in attachment && typeof attachment.assetVersion === 'number'"> · v{{ attachment.assetVersion }}</template></span></button><button type="button" class="icon-button tiny" :disabled="!!pending || busy" :aria-label="`移除附件 ${attachment.name}`" @click="removeAttachment(index)"><X :size="12" /></button></div><small>{{ attachmentTotal }}</small></div>
            <div v-if="attachmentPreview" class="attachment-preview"><header><strong :title="attachmentPreview.name">{{ attachmentPreview.name }}</strong><button type="button" class="icon-button tiny" aria-label="关闭附件预览" @click="previewAttachment = null"><X :size="13" /></button></header><img v-if="attachmentPreview.kind === 'image'" :src="`data:${attachmentPreview.mimeType};base64,${attachmentPreview.data}`" :alt="attachmentPreview.name" /><p v-else-if="attachmentPreview.kind === 'document'" class="document-attachment-note">发送时由主机提取文档文本，模型不会修改原文件。</p><pre v-else>{{ attachmentPreview.content }}</pre></div>
            <p v-if="referenceNotice" class="composer-notice" role="status">{{ referenceNotice }} <button type="button" @click="referenceNotice = ''"><X :size="12" /></button></p>
            <button v-if="undoPrompt && !pending" type="button" class="text-button" @click="prompt = undoPrompt; undoPrompt = ''">撤销替换，恢复原文</button>
            </div>
            <div class="composer-toolbar">
              <div class="composer-left">
                <input ref="attachmentInput" type="file" multiple :accept="ATTACHMENT_ACCEPT" class="visually-hidden" aria-label="选择附件" @change="addAttachments([...(($event.target as HTMLInputElement).files || [])])" />
                <button type="button" class="icon-button" :aria-label="needsAttachmentRecovery ? '重新选择并核对附件' : '添加附件'" :title="needsAttachmentRecovery ? attachmentRecoveryError : '文本、图片、PDF 和 Office 文件，最多 4 份；文本 64 KiB/份，其他 384 KiB/份'" :disabled="(!!pending && !needsAttachmentRecovery) || busy || attachmentReading || (!needsAttachmentRecovery && attachments.length >= 4)" @click="attachmentInput?.click()"><Paperclip :size="16" /></button>
                <button type="button" class="icon-button" aria-label="从项目添加引用" title="从项目选择文本、记忆或成果引用" :disabled="!workspace || !!pending || busy || attachmentReading" @click="showReferencePicker"><BookOpen :size="16" /></button>
                <button type="button" class="composer-option-trigger" :class="{ active: composerOptionsOpen }" aria-label="任务设置" :title="collaborationSummary || '任务设置'" :aria-expanded="composerOptionsOpen" @click="composerOptionsOpen = !composerOptionsOpen"><Wrench :size="14" /><span v-if="collaborationSummary">{{ collaborationSummary }}</span></button>
                <select v-model="taskKind" class="task-kind-select" aria-label="任务类型" :disabled="!!pending || busy" @change="taskModeChanged"><option v-for="(label, kind) in {conversation: taskKindLabels.conversation, analysis: taskKindLabels.analysis, coding: taskKindLabels.coding}" :key="kind" :value="kind">{{ label }}</option></select>
              </div>
              <div class="composer-right">
                <div class="engine-select" :title="selectedEngine ? [selectedEngine.name, selectedModel, engineStatusLabel(selectedEngine), engineCapabilityTag(selectedEngine)].filter(Boolean).join(' · ') : '选择执行引擎'">
                  <select v-model="engineId" aria-label="执行引擎" :disabled="!!pending || busy">
                    <option v-for="engine in engines" :key="engine.id" :value="engine.id" :disabled="!!taskKindBlocker(engine, taskKind)" :title="taskKindBlocker(engine, taskKind)">{{ engine.id === 'openai' && bootstrap?.settings.openaiModel ? 'API · ' + bootstrap.settings.openaiModel : engine.name }}{{ engine.ready ? '' : ' · 不可用' }}</option>
                  </select>
                  <ChevronDown :size="12" />
                </div>
                <button class="send-button" type="submit" :disabled="!canSubmit" :aria-label="primaryLabel" :title="primaryLabel + (sendMode === 'enter' ? ' · Enter' : ' · Ctrl+Enter')">
                  <LoaderCircle v-if="busy" :size="16" class="spin" />
                  <RotateCcw v-else-if="pending" :size="16" />
                  <ArrowUp v-else :size="16" />
                  <span v-if="pending">重试</span>
                  <span v-else-if="reviewing">{{ primaryLabel }}</span>
                  <span v-else-if="activeTurns.length">排队</span>
                </button>
              </div>
            </div>
          </form>
          <p v-if="attachmentError" class="inline-error composer-error" role="alert">{{ attachmentError }}</p><p v-else-if="attachmentRecoveryError" class="inline-error composer-error" role="alert">{{ attachmentRecoveryError }}</p><p v-if="attachmentReading" class="composer-help" role="status">正在读取附件…</p>
          <div v-if="!sessionId || effectiveKind !== 'conversation' || engineId === 'codex'" class="composer-context"><span class="composer-workspace-context"><Folder :size="12" /><select v-if="!sessionId && bootstrap?.workspaces.length" :value="workspaceId" aria-label="新对话目标工作区" :disabled="busy" @change="chooseWorkspace(($event.target as HTMLSelectElement).value)"><option v-for="target in bootstrap.workspaces" :key="target.id" :value="target.id">{{ target.name }}</option></select><span v-else>{{ workspace?.name || '通用空间' }}</span></span><span :title="executionScope" :class="{ 'scope-writable': taskKind === 'coding', 'scope-diagnostic': taskKind === 'diagnostic' }">{{ effectiveKind === 'coding' ? '编程 · 按引擎配置写入与执行' : effectiveKind === 'analysis' ? '只读项目分析' : taskKind === 'diagnostic' ? '主机状态与工作区摘要 · 不写入项目' : engineId === 'codex' ? 'Codex 原生只读对话' : '普通对话' }}</span></div>
          <p v-if="localAction && intent?.target === 'chat'" class="composer-help">{{ localAction === 'method' ? '提取上一项任务的做法' : '处理本条记忆指令' }} · 本机完成</p>
          <p v-else-if="submissionError && !pending && !reviewing" class="inline-error composer-error" role="alert">{{ submissionError }} <button v-if="!selectedEngine?.ready || !engines.some(engine => engine.ready && engine.id !== 'local')" type="button" class="text-button" @click="settingsOpen = true">连接模型</button></p>
          <div v-else-if="!engines.some(engine => engine.ready && engine.id !== 'local')" class="composer-help no-model-note" role="status"><span>尚未连接模型</span><button type="button" class="text-button" @click="settingsOpen = true">连接模型</button></div>
        </div>
      </div>
    </main>

    <aside v-if="agentTurn" class="agent-inspector" aria-label="子智能体">
      <header><strong>子智能体</strong><button ref="agentClose" class="icon-button" aria-label="关闭子智能体" @click="closeAgents"><X :size="17" /></button></header>
      <div :key="agentTurn.id" class="agent-scroll">
        <p class="agent-prompt">{{ requestSummary(agentTurn) }}</p>
        <CollaborationPanel :turn="agentTurn" docked :detail="collaborationDetails[agentTurn.id]" :loading="collaborationLoading[agentTurn.id]" :error="collaborationErrors[agentTurn.id]" :busy="turnBusy === agentTurn.id"
          @cancel="turnAction(agentTurn, 'cancel')" @retry="turnAction(agentTurn, 'retry')" @refresh="app.refreshCollaboration(agentTurn.id)" />
      </div>
    </aside>
    <ResourcePanel v-show="!agentTurn && mainView === 'chat' && (wide ? desktopInspectorOpen : true)" :key="`${workspaceId}:${sessionId}`" :class="{ 'mobile-open': toolsOpen }" :workspace="workspace" :session-id="sessionId" :turn-id="detail?.turns.at(-1)?.id" :revision="revision" :active-tab="activeTab" :visible="inspectorVisible" :pinned="inspectorPinned" :recommended-tab="recommendedTab" :source-message="documentSource" :asset-id="documentAssetId" :document-draft-id="documentIntentDraftId" :can-append="!pending && !busy" @tab="activeTab = $event" @pin="inspectorPinned = !inspectorPinned" @close="wide ? (desktopInspectorOpen = false) : (toolsOpen = false)" @add-memory="openMemory()" @source="showSource" @capability="navigateView('capabilities', $event)" @append-page="appendBrowserPage" @open-document="openDocument" @saved="documentSaved" @reference="addDocumentReference" @dirty-change="handleDocumentDirty" @error="error = $event" />

    <WorkbenchSearch v-if="searchOpen" :workspaces="bootstrap?.workspaces || []" :sessions="allSessions" :workspace-id="workspaceId" :revision="revision" @close="searchOpen = false" @select="selectSession" @workspace="id => { searchOpen = false; chooseWorkspace(id) }" @asset="selectAssetFromSearch" />
    <LibraryPanel v-if="libraryOpen" :workspace="workspace" :session-id="sessionId" :online="connection === 'online'" :can-attach="!pending && !busy && !attachmentReading" @close="libraryOpen = false" @reference="value => { libraryOpen = false; navigateView('chat'); addDocumentReference(value) }" @source="id => { libraryOpen = false; selectSession(id) }" />
    <TaskCenter :initial-schedules="initialSchedules" :current-session-id="sessionId" :current-workspace-id="workspaceId" @create-session="createScheduledSession" @return-to-composer="returnToComposer" :goal-entry="goalEntry" :intent-draft="taskIntentDraft" v-if="taskCenterOpen && bootstrap" :data="bootstrap" :sessions="allSessions" :workspaces="bootstrap?.workspaces || []" :workspace-id="workspaceId" :engines="engines" :states="sessionStates" :running="bootstrap?.stats.running || 0" :queued="bootstrap?.stats.queued || 0" :revision="revision" :online="connection === 'online'" :perform-action="(turn, action) => action === 'cancel' ? app.cancel(turn) : app.retry(turn)" @close="taskCenterOpen = false; taskIntentDraft = null; goalEntry = false" @select="selectSession" @changed="app.refresh" @handoff="handleTaskIntentHandoff" />
    <ReferencePicker v-if="referencePickerOpen && workspace" :workspace="workspace" :selected-names="attachments.map(item => item.name)" :disabled="!!pending || busy || attachmentReading" @close="referencePickerOpen = false" @reference="addDocumentReference" />

    <SettingsDialog v-if="settingsOpen && bootstrap" ref="settingsDialog" :online="connection === 'online'" @open-session="id => { settingsOpen = false; selectSession(id) }" :data="bootstrap" @close="settingsOpen = false" @saved="app.refresh" @logout="settingsOpen = false; app.logout()" />
    <div v-if="codingIntentPending" class="modal-scrim" @click.self="closeModal">
      <section class="modal form-modal narrow-modal" role="dialog" aria-modal="true" aria-labelledby="coding-intent-title">
        <header class="modal-header"><div class="title-with-icon"><ShieldCheck :size="17" /><h2 id="coding-intent-title">确认隔离编程范围</h2></div><button class="icon-button" aria-label="关闭" @click="closeModal"><X :size="18" /></button></header>
        <div class="modal-body">
          <p class="muted small">本次使用 Codex 在独立的 Git 工作树中执行。确认后立即提交。</p>
          <div class="intent-confirm-facts"><span>目标工作区<strong>{{ codingIntentWorkspace?.name || '未选择' }}</strong></span><span>执行引擎<strong>{{ codingIntentEngine?.name || 'Codex 未连接' }}</strong></span></div>
          <div class="intent-confirm-goal"><small>任务目标</small><p>{{ codingIntentPending.goal }}</p></div>
          <label class="collaboration-toggle intent-confirm-consent"><input v-model="codingIntentConsent" type="checkbox" aria-label="授权在独立 Git 工作树中修改并运行命令" /><span><strong>我授权在独立 Git 工作树中修改文件并运行命令</strong><small>子任务的改动会汇总到独立工作树，原项目目录不会自动更新。</small></span></label>
          <p v-if="codingIntentBlocker" class="inline-error" role="alert">{{ codingIntentBlocker }}</p>
          <div class="form-actions"><button type="button" class="button secondary" @click="closeModal">返回</button><button type="button" class="button primary" :disabled="!canConfirmCodingIntent" @click="confirmCodingIntent">授权并提交</button></div>
        </div>
      </section>
    </div>
    <div v-if="workspaceDialog" class="modal-scrim" @click.self="closeModal">
      <section class="modal form-modal" role="dialog" aria-modal="true" aria-labelledby="workspace-title">
        <header class="modal-header"><h2 id="workspace-title">添加工作区</h2><button class="icon-button" aria-label="关闭" :disabled="dialogBusy" @click="closeModal"><X :size="18" /></button></header>
        <form class="modal-body" @submit.prevent="createWorkspace">
          <div class="workspace-kind">
            <button type="button" :class="{ active: workspaceKind === 'general' }" @click="workspaceKind = 'general'"><MessageSquare :size="17" /><strong>通用工作区</strong><small>由应用创建并管理目录</small></button>
            <button type="button" :class="{ active: workspaceKind === 'project' }" @click="workspaceKind = 'project'"><FolderGit2 :size="17" /><strong>已有项目</strong><small>连接 Windows 主机上的目录</small></button>
          </div>
          <label>工作区名称<input v-model="workspaceName" placeholder="例如：OmnisAgent" required maxlength="120" /></label>
          <label v-if="workspaceKind === 'project'">
            Windows 主机上的项目路径
            <div class="path-picker-row">
              <input v-model="workspacePath" placeholder="例如：D:\Projects\my-project" required spellcheck="false" />
              <button v-if="desktopPickerAvailable" type="button" class="button secondary" @click="pickWorkspaceDirectory"><FolderOpen :size="14" />浏览…</button>
            </div>
            <small>使用主机上已存在的目录；手机端需手动填写主机路径。</small>
          </label>
          <p v-else class="muted small">工作区保存在应用数据目录中，可以用于日常对话和任务。</p>
          <p v-if="dialogError" class="inline-error" role="alert">{{ dialogError }}</p>
          <div class="form-actions"><button type="button" class="button secondary" :disabled="dialogBusy" @click="closeModal">取消</button><button type="submit" class="button primary" :disabled="dialogBusy">{{ dialogBusy ? '创建中…' : '创建工作区' }}</button></div>
        </form>
      </section>
    </div>
    <div v-if="workspaceRenameDialog" class="modal-scrim" @click.self="closeModal">
      <section class="modal form-modal narrow-modal" role="dialog" aria-modal="true" aria-labelledby="ws-rename-title">
        <header class="modal-header"><h2 id="ws-rename-title">重命名工作区</h2><button class="icon-button" aria-label="关闭" @click="closeModal"><X :size="18" /></button></header>
        <form class="modal-body" @submit.prevent="saveWorkspaceRename"><label>工作区名称<input v-model="editingWorkspaceName" required maxlength="120" /></label><p v-if="dialogError" class="inline-error" role="alert">{{ dialogError }}</p><div class="form-actions"><button type="button" class="button secondary" @click="closeModal">取消</button><button type="submit" class="button primary" :disabled="dialogBusy">保存</button></div></form>
      </section>
    </div>
    <div v-if="renameDialog" class="modal-scrim" @click.self="closeModal">
      <section class="modal form-modal narrow-modal" role="dialog" aria-modal="true" aria-labelledby="rename-title">
        <header class="modal-header"><h2 id="rename-title">重命名对话</h2><button class="icon-button" aria-label="关闭" @click="closeModal"><X :size="18" /></button></header>
        <form class="modal-body" @submit.prevent="renameSession"><label>对话标题<input v-model="sessionTitle" required maxlength="160" /></label><p v-if="dialogError" class="inline-error" role="alert">{{ dialogError }}</p><div class="form-actions"><button type="button" class="button secondary" @click="closeModal">取消</button><button type="submit" class="button primary" :disabled="dialogBusy">保存</button></div></form>
      </section>
    </div>
    <div v-if="memoryDialog" class="modal-scrim" @click.self="closeModal">
      <section class="modal form-modal" role="dialog" aria-modal="true" aria-labelledby="memory-title">
        <header class="modal-header"><div class="title-with-icon"><BookOpen :size="17" /><h2 id="memory-title">保存项目记忆</h2></div><button class="icon-button" aria-label="关闭" :disabled="dialogBusy" @click="closeModal"><X :size="18" /></button></header>
        <form class="modal-body" @submit.prevent="saveMemory"><p class="muted">保存明确、有用的约定，供当前项目的后续任务参考。</p><label>标题<input v-model="memoryTitle" placeholder="这条经验或约定是什么？" required maxlength="160" /></label><label>内容<textarea v-model="memoryContent" rows="7" required maxlength="12000" placeholder="写下需要记住的内容…" /><small :class="{ danger: memoryTooLong }">{{ memoryContent.length.toLocaleString() }} / 12,000 字{{ memoryTooLong ? ' · 请精简后保存' : '' }}</small></label><div class="source-note"><ArrowUpRight :size="14" />{{ memorySource ? '保留来源消息链接' : '保留来源对话链接' }}</div><p v-if="dialogError" class="inline-error" role="alert">{{ dialogError }}</p><div class="form-actions"><button type="button" class="button secondary" :disabled="dialogBusy" @click="closeModal">取消</button><button type="submit" class="button primary" :disabled="dialogBusy || memoryTooLong">{{ dialogBusy ? '保存中…' : '保存记忆' }}</button></div></form>
      </section>
    </div>
  </div>
</template>

<style scoped>
.intent-confirm-facts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; border-block: 1px solid var(--line); padding: 10px 0; }
.intent-confirm-facts span { display: grid; gap: 4px; color: var(--muted); font-size: 11px; }
.intent-confirm-facts strong { color: var(--ink); font-size: 12px; overflow-wrap: anywhere; }
.intent-confirm-goal { display: grid; gap: 5px; border-left: 2px solid var(--line-strong); padding-left: 9px; }
.intent-confirm-goal small { color: var(--muted); font-size: 10px; }
.intent-confirm-goal p { max-height: 110px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink-secondary); font-size: 12px; line-height: 1.5; }
.intent-confirm-consent { border: 1px solid #f3d8a5; border-radius: 8px; background: #fffbf2; padding: 9px; }
@media (max-width: 540px) { .intent-confirm-facts { grid-template-columns: 1fr; } }
</style>
