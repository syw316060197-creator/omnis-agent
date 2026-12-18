import { delegatedAnalysis } from './delegated-analysis.js'
import type { DelegationEngineId, Message, Turn, Usage, Workspace } from '../shared/types.js'
import type { CollaborationStage } from '../shared/collaboration.js'
import type { LibraryReference } from '../shared/library.js'
import type { ToolInvocationEvidence } from '../shared/tool-router.js'
import type { WorkflowRoleEngine } from '../shared/workflows.js'
import type { EngineAdapter, ExecutionRequest, ModelRouteSelection } from './engines.js'
import type { VerifiedQuickJsProvider } from './tool-router.js'
import { Repository, type NativeSessionBinding, type NativeSessionIdentity } from './repository.js'
import { trustedRoot } from './files.js'
import { assertEngineTask } from './engine-policy.js'
import { deltaRedactor } from './stream-redaction.js'
import { codingSynthesis, collaborationPrompt } from './collaboration.js'
import { recallMemoryContext } from './memory-search.js'
import { createCodingChild, finishCodingChild, integrateCoding, prepareCoding } from './coding-worktrees.js'
import { WorkspaceReservations, type WorkspaceAccessMode } from './workspace-access.js'
import { openTaskToolAccess } from './tool-router.js'
import { checkRequiredFiles, completionCriteriaInstruction } from './task-acceptance.js'
import { captureConversation, imageTokenEstimate, isContinuationRequest, planContext } from './context.js'
import { codexResumeUsage, mainNativeTurn, nativeEngineIds, nativeHistorySince, nativeInput, nativePermissionKey } from './native-session.js'
import { recordEngineEvidence } from './engine-evidence.js'

export interface TurnInstrumentation {
  capabilities?: ExecutionRequest['capabilities']
  onTrace?: ExecutionRequest['onTrace']
  onObservedModel?: ExecutionRequest['onObservedModel']
  redact?(text: string): string
  streamSecrets?: string[]
  finish(turn: Turn): void
}
export interface InstrumentSettings { codexModel: string; rootTaskId?: string; attemptId?: string; taskKind?: string; engineId?: string; model?: string; modelProvenance?: 'observed' | 'configured' | 'unknown' }
export type InstrumentTurn = (turn: Turn, workspace: Workspace, signal: AbortSignal, settings?: InstrumentSettings) => TurnInstrumentation
export interface SchedulerHooks {
  authorizeSchedule?: (turn: Turn) => void
  localReply?: (turn: Turn, workspace: Workspace) => string | undefined
  taskRecall?: (workspaceId: string, sessionId: string, turnId: string) => void
  memoryContext?: (workspaceId: string, query: string, sessionId?: string, turnId?: string) => string
  afterComplete?: (turn: Turn) => Promise<void>
  childAnalysisModel?: () => string | undefined
  verifiedTools?: (turn: Turn, workspace: Workspace, settings: { codexModel: string; apiModel?: string }) => VerifiedQuickJsProvider | undefined
  publish?: (type: string, payload: unknown, sessionId: string) => void
  beforeTurn?: () => Promise<unknown>
  managedMcpArgs?: () => string[]
  secrets?: string[] | (() => string[])
}
type GoalWorkflowRole = 'goal-planner' | 'goal-task' | 'goal-reviewer' | 'goal-correction' | 'goal-replanner'
interface GoalWorkflowIdentity { workflowId: string; nodeId: string; workspaceId: string; role: GoalWorkflowRole; roleEngine?: WorkflowRoleEngine; sources: LibraryReference[]; allowVerifiedTools: boolean; allowedCapabilityIds: string[] }
const GOAL_WORKFLOW_TEMPLATE_ID = 'builtin-goal-review'
const GOAL_WORKFLOW_ROLES = new Set<GoalWorkflowRole>(['goal-planner', 'goal-task', 'goal-reviewer', 'goal-correction', 'goal-replanner'])
function recordObject(value: unknown): value is Record<string, any> { return value !== null && typeof value === 'object' && !Array.isArray(value) }

/** User text and request-id prefixes are not enough to authorize workflow routing. */
function goalWorkflowIdentity(repository: Repository, turn: Turn, workspace: Workspace): GoalWorkflowIdentity | undefined {
  try {
    const matches: GoalWorkflowIdentity[] = []
    for (const run of repository.workflowRunsByAttemptRequestId(turn.clientRequestId)) {
      if (!recordObject(run) || run.templateId !== GOAL_WORKFLOW_TEMPLATE_ID || run.workspaceId !== workspace.id || !Array.isArray(run.nodes)) continue
      for (const node of run.nodes) {
        if (!recordObject(node) || !node.workflowRole || !GOAL_WORKFLOW_ROLES.has(node.workflowRole) || node.taskKind !== 'analysis' || !['queued', 'running'].includes(node.status) || node.turnId !== turn.id || !Array.isArray(node.attempts)) continue
        const attempts = node.attempts.filter((attempt: unknown) => recordObject(attempt) && ['queued', 'running'].includes(attempt.status) && attempt.requestId === turn.clientRequestId && attempt.turnId === turn.id && attempt.engineId === turn.engineId)
        if (attempts.length !== 1 || typeof run.id !== 'string' || typeof node.id !== 'string') continue
        const role = node.workflowRole as GoalWorkflowRole
        const roleKey = role === 'goal-planner' || role === 'goal-replanner' ? 'planner' : role === 'goal-reviewer' ? 'reviewer' : 'task'
        const roleEngine = recordObject(run.roleEngines) && recordObject(run.roleEngines[roleKey]) ? run.roleEngines[roleKey] as WorkflowRoleEngine : undefined
        if (roleEngine?.engineId && roleEngine.engineId !== turn.engineId) continue
        const rawSources = Array.isArray(run.sources) ? run.sources : []
        const sources = rawSources.filter((source: unknown): source is LibraryReference => recordObject(source) && typeof source.name === 'string' && typeof source.content === 'string').map(source => ({ name: source.name, content: source.content }))
        const policy: Record<string, any> = recordObject(run.policy) ? run.policy : {}
        const allowVerifiedTools = policy.allowVerifiedTools === true
        const allowedCapabilityIds = Array.isArray(policy.allowedCapabilityIds) && policy.allowedCapabilityIds.length > 0 && policy.allowedCapabilityIds.length <= 8 && policy.allowedCapabilityIds.every((id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 128) && new Set(policy.allowedCapabilityIds).size === policy.allowedCapabilityIds.length
          ? [...policy.allowedCapabilityIds as string[]] : []
        matches.push({ workflowId: run.id, nodeId: node.id, workspaceId: workspace.id, role, roleEngine, sources, allowVerifiedTools, allowedCapabilityIds })
      }
    }
    return matches.length === 1 ? matches[0] : undefined
  } catch {
    // A damaged optional workflow record must never turn a normal turn into a failure or a privileged route.
    return undefined
  }
}

/** Persist bounded tool receipts only to the matching, still-current workflow attempt. */
function persistGoalToolEvidence(repository: Repository, identity: GoalWorkflowIdentity, turn: Turn, evidence: ToolInvocationEvidence): void {
  const run = repository.workflowRun(identity.workflowId)
  if (!recordObject(run) || run.templateId !== GOAL_WORKFLOW_TEMPLATE_ID || run.workspaceId !== identity.workspaceId || !Array.isArray(run.nodes)) return
  const node = run.nodes.find(item => recordObject(item) && item.id === identity.nodeId && item.workflowRole === identity.role && item.taskKind === 'analysis' && item.turnId === turn.id)
  if (!recordObject(node) || !Array.isArray(node.attempts)) return
  const attempts = node.attempts.filter((attempt: unknown) => recordObject(attempt) && attempt.requestId === turn.clientRequestId && attempt.turnId === turn.id && attempt.engineId === turn.engineId)
  if (attempts.length !== 1) return
  if (!Array.isArray(attempts[0].toolEvidence)) attempts[0].toolEvidence = []
  const receipts = attempts[0].toolEvidence as unknown[]
  if (receipts.some(item => recordObject(item) && item.id === evidence.id)) return
  if (receipts.length >= 16) return
  receipts.push(evidence)
  repository.saveWorkflowRun(run)
}

function persistGoalWorkflowRoute(repository: Repository, identity: GoalWorkflowIdentity, turn: Turn, route: ModelRouteSelection): void {
  try {
    if (!GOAL_WORKFLOW_ROLES.has(identity.role) || !['main', 'low-cost'].includes(route.requested) || !['main', 'low-cost'].includes(route.selected)) return
    const run = repository.workflowRun(identity.workflowId)
  if (!recordObject(run) || run.templateId !== GOAL_WORKFLOW_TEMPLATE_ID || run.workspaceId !== identity.workspaceId || !Array.isArray(run.nodes)) return
    for (const node of run.nodes) {
      if (!recordObject(node) || node.id !== identity.nodeId || node.workflowRole !== identity.role || node.turnId !== turn.id || !Array.isArray(node.attempts)) continue
      const attempts = node.attempts.filter((attempt: unknown) => recordObject(attempt) && attempt.requestId === turn.clientRequestId && attempt.turnId === turn.id)
      if (attempts.length !== 1) return
      attempts[0].routing = { requested: route.requested, selected: route.selected, model: route.model, reason: route.reason }
      repository.saveWorkflowRun(run)
      return
    }
  } catch {
    // Routing evidence is best-effort; it cannot change model execution or task completion.
  }
}

interface Runtime {
  turn: Turn
  workspace: Workspace
  controller: AbortController
  deadline: number
  timer: ReturnType<typeof setTimeout>
  engine?: EngineAdapter
  childEngine?: EngineAdapter
  codexModel: string
  childCodexModel: string
  childApiModel?: string
  nativeModels: Map<string, string>
  delegationEngines: Map<string, EngineAdapter>
  delegationTokenBudget: number
  codingBase?: string
  memory: string
  context: Message[]
  handoff: string
  contextTokens: number
  reserveOutputTokens: number
  images: NonNullable<Turn['images']>
  latestFailedRequest?: ExecutionRequest['latestFailedRequest']
  captured: boolean
  completionNotified?: boolean
}
interface Active { controller: AbortController; promise: Promise<void>; sessionId: string; turnId: string }

export class Scheduler {
  private active = new Map<string, Active>()
  private roots = new Map<string, Runtime>()
  private reservations = new WorkspaceReservations()
  private stopped = false
  private scheduled = false
  constructor(private repository: Repository, private engines: Map<string, EngineAdapter>, private redact: (text: string) => string = text => text, private instrument?: InstrumentTurn, private hooks: SchedulerHooks = {}) {}
  isIdle() { const stats = this.repository.stats(); return this.active.size === 0 && this.roots.size === 0 && this.reservations.size === 0 && stats.queued === 0 && stats.running === 0 }
  notify() {
    if (this.stopped || this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => { this.scheduled = false; if (!this.stopped) this.pump() })
  }
  private access(turn: Turn): WorkspaceAccessMode { return turn.taskKind === 'analysis' || turn.taskKind === 'diagnostic' || turn.engineId === 'local' ? 'shared' : 'exclusive' }
  private workspace(turn: Turn) { return this.repository.workspace(this.repository.session(turn.sessionId).workspaceId) }
  private pump() {
    const configured = this.repository.setting('maxParallel', 8)
    const maximum = Number.isFinite(configured) ? Math.min(16, Math.max(1, Math.floor(configured))) : 8
    while (!this.stopped && this.active.size < maximum) {
      const candidates = this.repository.executionCandidates([...this.roots.values()].map(run => run.turn.sessionId))
      const candidate = candidates.find(({ turn, stage }, index) => {
        if (stage) {
          const runtime = this.roots.get(turn.id)
          if (!runtime || runtime.controller.signal.aborted) return false
          // A budgeted root settles one provider attempt before admitting the next.
          if (runtime.turn.autoDelegate && runtime.delegationTokenBudget > 0 && [...this.active.values()].some(run => run.turnId === turn.id)) return false
          const budgetError = this.delegationBudgetError(runtime)
          if (budgetError) { this.repository.failCollaboration(turn.id, budgetError); runtime.controller.abort(new Error(budgetError)); this.cleanupRoot(turn.id); return false }
          return true
        }
        const mode = this.access(turn), root = this.workspace(turn).path
        const earlierExclusiveWaiters = mode === 'shared'
          ? candidates.slice(0, index).filter(previous => !previous.stage && this.access(previous.turn) === 'exclusive').map(previous => this.workspace(previous.turn).path)
          : []
        return this.reservations.canReserve(turn.id, root, mode, earlierExclusiveWaiters)
      })
      if (!candidate) break
      let turn = candidate.turn, stage = candidate.stage, runtime = this.roots.get(turn.id)
      if (!stage) {
        const claimed = this.repository.claimNext([...this.roots.values()].map(run => run.turn.sessionId), queued => queued.id === turn.id)
        if (!claimed) continue
        turn = claimed
        const workspace = this.workspace(turn)
        if (!turn.collaboration && turn.localAction && !goalWorkflowIdentity(this.repository, turn, workspace)) {
          const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 }
          try {
            const reply = this.hooks.localReply?.(turn, workspace)
            if (typeof reply !== 'string' || !reply.trim()) throw new Error('本地操作处理器暂时不可用，请稍后重试。')
            this.repository.finish(turn.id, 'completed', reply, usage)
          } catch (error) { this.repository.finish(turn.id, 'failed', '', usage, this.redact(error instanceof Error ? error.message : '本地操作失败').slice(0, 4000)) }
          continue
        }
        const controller = new AbortController()
        this.reservations.reserve(turn.id, workspace.path, this.access(turn))
        const deadline = Date.parse(turn.startedAt!) + this.repository.timeoutSeconds(turn.id) * 1000
        const timer = setTimeout(() => {
          if (turn.collaboration) this.repository.failCollaboration(turn.id, 'Collaboration total deadline exceeded')
          else this.repository.finish(turn.id, 'failed', '', undefined, 'Execution total deadline exceeded')
          controller.abort(new Error('Execution total deadline exceeded'))
          this.cleanupRoot(turn.id); this.notify()
        }, Math.max(1, deadline - Date.now()))
        runtime = { turn, workspace, controller, deadline, timer, engine: undefined, childEngine: undefined, codexModel: '', childCodexModel: '', nativeModels: new Map(), delegationEngines: new Map(), delegationTokenBudget: 0, memory: '', context: [], handoff: '', contextTokens: 0, reserveOutputTokens: 0, images: turn.images ?? [], captured: false }
        this.roots.set(turn.id, runtime)
        if (turn.collaboration) stage = this.repository.claimCollaborationStage(turn.id) ?? undefined
      } else stage = this.repository.claimCollaborationStage(turn.id, stage.id) ?? undefined
      if (!runtime || (turn.collaboration && !stage)) { this.cleanupRoot(turn.id); continue }
      const key = stage?.id ?? turn.id, current = runtime
      // Actual stages own slots. A waiting parent owns its session and workspace only.
      const promise = Promise.resolve().then(() => this.execute(current, stage)).finally(() => {
        this.active.delete(key); this.cleanupRoot(turn.id); this.notify()
      })
      this.active.set(key, { controller: runtime.controller, promise, sessionId: turn.sessionId, turnId: turn.id })
    }
  }
  private cleanupRoot(id: string) {
    if ([...this.active.values()].some(run => run.turnId === id)) return
    const runtime = this.roots.get(id)
    if (runtime && this.repository.getTurn(id).status !== 'running') {
      clearTimeout(runtime.timer); this.roots.delete(id); this.reservations.release(id)
    }
  }
  private delegationBudgetError(runtime: Runtime): string | undefined {
    if (!runtime.turn.autoDelegate || runtime.delegationTokenBudget <= 0) return undefined
    const { inputTokens, outputTokens } = this.repository.collaborationSettledUsage(runtime.turn.id)
      // inputTokens is the provider's total input count and already includes cache reads.
      // cachedTokens is a breakdown of that count, so adding it again would double count.
    if (typeof inputTokens !== 'number' || typeof outputTokens !== 'number' || !Number.isFinite(inputTokens) || !Number.isFinite(outputTokens) || inputTokens < 0 || outputTokens < 0) return 'Automatic delegation token budget cannot be verified because settled usage is unknown'
    const consumed = inputTokens + outputTokens
    return consumed >= runtime.delegationTokenBudget ? 'Automatic delegation token budget exhausted' : undefined
  }
  private authorizedDelegates(turn: Turn): DelegationEngineId[] {
    const current = this.repository.setting<DelegationEngineId[]>('delegationEngines', [])
    return (turn.delegationEngines ?? []).filter(id => id !== turn.engineId && Array.isArray(current) && current.includes(id) && this.engines.get(id)?.descriptor.ready && this.engines.get(id)?.descriptor.capabilities.textDelegation === true)
  }
  private capture(runtime: Runtime) {
    if (runtime.captured) return
    const { turn, workspace } = runtime
    const selected = this.engines.get(turn.engineId)
    runtime.engine = selected?.snapshot?.() ?? selected
    runtime.codexModel = this.repository.setting('codexModel', '')
    for (const id of nativeEngineIds) runtime.nativeModels.set(id, this.repository.setting(id + 'Model', ''))
    if (turn.autoDelegate) {
      if (!turn.collaboration || turn.nestedAnalysis || turn.childEngineId || turn.childModel) throw new Error('Automatic delegation cannot run with manual collaboration or nested analysis')
      if (!runtime.engine?.descriptor.capabilities.textDelegation) throw new Error('Main engine cannot plan independent text-only delegation')
      const allowed = this.authorizedDelegates(turn)
      if (!allowed.length) throw new Error('Automatic delegation requires another ready, authorized text-only engine')
      for (const id of allowed) { const engine = this.engines.get(id)!; runtime.delegationEngines.set(id, engine.snapshot?.() ?? engine) }
      const budget = this.repository.setting('delegationTokenBudget', 0)
      if (!Number.isSafeInteger(budget) || budget < 0 || budget > 10_000_000) throw new Error('Automatic delegation token budget setting is invalid')
      runtime.delegationTokenBudget = budget
    }
    const childEngineId = turn.childEngineId ?? turn.engineId
    const selectedChild = childEngineId === turn.engineId ? selected : this.engines.get(childEngineId)
    runtime.childEngine = childEngineId === turn.engineId ? runtime.engine : selectedChild?.snapshot?.() ?? selectedChild
    runtime.childCodexModel = turn.childModel && childEngineId === 'codex' ? turn.childModel : runtime.codexModel
    if (turn.collaboration && childEngineId === 'openai') runtime.childApiModel = turn.childModel || this.hooks.childAnalysisModel?.() || undefined
    if (turn.collaboration && !turn.autoDelegate && turn.taskKind === 'analysis' && !runtime.childEngine?.descriptor.ready) throw new Error(runtime.childEngine?.descriptor.reason ?? 'Child engine is unavailable')
    this.hooks.taskRecall?.(workspace.id, turn.sessionId, turn.id)
    runtime.memory = this.hooks.memoryContext?.(workspace.id, turn.prompt, turn.sessionId, turn.id) ?? recallMemoryContext(this.repository.recentMemories(workspace.id), turn.prompt)
    const profileTokens = runtime.engine?.contextTokens ?? Math.max(1024, Math.floor((runtime.engine?.descriptor.capabilities.maxContextChars ?? 400000) / 3))
    const captured = captureConversation(this.repository.exportMessages(turn.sessionId), id => this.repository.getTurn(id), turn.id, profileTokens)
    const continuing = isContinuationRequest(turn.prompt)
    const latestFailedRequest = continuing && captured.latestFailedRequest ? { prompt: captured.latestFailedRequest, ...(captured.latestFailedError ? { diagnostic: this.redact(captured.latestFailedError) } : {}) } : undefined
    const plan = planContext({ history: captured.history, prompt: turn.prompt, memory: runtime.memory, handoff: captured.handoff, latestFailedRequest: latestFailedRequest?.prompt, latestFailedDiagnostic: latestFailedRequest?.diagnostic, imageTokens: runtime.images.reduce((total, image) => total + imageTokenEstimate(image), 0), profile: { contextTokens: profileTokens } })
    runtime.context = plan.context; runtime.memory = plan.memory; runtime.handoff = plan.handoff; runtime.contextTokens = plan.contextTokens; runtime.reserveOutputTokens = plan.reserveOutputTokens
    runtime.latestFailedRequest = latestFailedRequest
    runtime.captured = true
  }
  private async execute(runtime: Runtime, stage?: CollaborationStage) {
    const { turn, workspace, controller } = runtime, signal = controller.signal
    const workflowIdentity = goalWorkflowIdentity(this.repository, turn, workspace)
    const modelRoute = workflowIdentity ? workflowIdentity.role === 'goal-task' ? 'low-cost' as const : 'main' as const : undefined
    const onModelRoute = workflowIdentity ? (route: ModelRouteSelection) => persistGoalWorkflowRoute(this.repository, workflowIdentity, turn, route) : undefined
    const automatic = turn.autoDelegate === true
    const coding = turn.taskKind === 'coding' && turn.collaboration === true && !automatic
    const autoPlan = automatic && stage?.kind === 'plan'
    const autoChild = automatic && stage?.kind === 'child'
    const textOnly = autoPlan || autoChild
    const nativeChat = (turn.taskKind ?? 'conversation') === 'conversation' && nativeEngineIds.has(turn.engineId)
    const persistentNativeTurn = mainNativeTurn(turn) && (!stage || (automatic && stage.kind === 'synthesis'))
    const codingChild = coding && stage?.kind === 'child'
    const codingPlan = coding && stage?.kind === 'plan'
    let instrumentation: TurnInstrumentation | undefined, toolAccess: Awaited<ReturnType<typeof openTaskToolAccess>> | undefined
    let executionWorkspace = workspace
    let engine: EngineAdapter | undefined, codexModel = runtime.codexModel, apiModel: string | undefined
    let observedUsage: Usage | undefined
    let activeAttempt: Promise<import('./engines.js').ExecutionResult> | undefined
    let nativeBinding: NativeSessionBinding | undefined
    let nativeIdentity: NativeSessionIdentity | undefined
    const redact = (text: string) => {
      for (const secret of toolAccess?.secrets ?? []) if (secret) text = text.split(secret).join('[redacted]')
      return this.redact(instrumentation?.redact?.(text) ?? text)
    }
    try {
      try {
        // Pin engine, settings, project notes and history before background cleanup yields.
        this.capture(runtime)
        codexModel = runtime.codexModel
        engine = autoChild ? runtime.delegationEngines.get(stage!.engineId ?? '') : stage?.kind === 'child' && !coding ? runtime.childEngine : runtime.engine
        if (!runtime.engine?.descriptor.ready) throw new Error(runtime.engine?.descriptor.reason ?? 'Engine is unavailable')
        if (!engine?.descriptor.ready) throw new Error(engine?.descriptor.reason ?? 'Child engine is unavailable')
        if (runtime.images.length && engine.descriptor.id !== 'openai') throw new Error('Image attachments require the OpenAI-compatible engine')
        assertEngineTask(runtime.engine.descriptor, turn.taskKind)
        if (stage?.kind === 'child' && !coding && !automatic) assertEngineTask(engine.descriptor, 'analysis')
        if (codingChild) assertEngineTask(engine.descriptor, 'coding')
        if (nativeChat && !runtime.engine.descriptor.capabilities.nativeChat) throw new Error('Native engine does not support a safe read-only conversation')
        if (autoChild && (!stage?.engineId || !this.authorizedDelegates(turn).includes(stage.engineId as DelegationEngineId) || !engine.descriptor.capabilities.textDelegation)) throw new Error('Automatic delegation child engine is no longer authorized or available')
        if (stage) this.repository.setCollaborationStageEngine(turn.id, stage.id, engine.descriptor.id)
        if (stage?.kind === 'child' && !coding && !automatic) {
          codexModel = runtime.childCodexModel
          apiModel = runtime.childApiModel
        }
        if (workflowIdentity?.roleEngine?.model && turn.engineId === 'openai') apiModel = workflowIdentity.roleEngine.model
        signal.throwIfAborted()
        const nonCodexNativeCoding = turn.taskKind === 'coding' && nativeEngineIds.has(turn.engineId) && turn.engineId !== 'codex'
        if (!runtime.images.length && !workflowIdentity && turn.taskKind !== 'analysis' && !coding && !nativeChat && !textOnly && !nonCodexNativeCoding) instrumentation = this.instrument?.(turn, workspace, signal, { codexModel: runtime.codexModel, rootTaskId: this.repository.rootTaskId(turn.id), attemptId: turn.id, taskKind: turn.taskKind ?? 'conversation', engineId: engine.descriptor.id, ...(runtime.codexModel && turn.engineId === 'codex' ? { model: runtime.codexModel, modelProvenance: 'configured' as const } : { modelProvenance: 'unknown' as const }) })
        if (runtime.images.length && (turn.taskKind === 'analysis' || instrumentation?.capabilities)) throw new Error('Images cannot be used with project or Evolution tool access')
      } finally {
        // An unavailable engine rejects admission without disturbing background jobs.
        // Cancellation still needs to drain work before releasing the reservation.
        if ((runtime.captured || signal.aborted) && (!coding || codingPlan)) await this.hooks.beforeTurn?.()
      }
      signal.throwIfAborted()
      if (!engine?.descriptor.ready) throw new Error(engine?.descriptor.reason ?? 'Engine is unavailable')
      if (turn.schedule) {
        if (turn.taskKind !== 'analysis' || turn.collaboration || workflowIdentity || !this.hooks.authorizeSchedule) throw new Error('无法核实原计划，未执行本次任务。')
        this.hooks.authorizeSchedule(turn)
      }
      const { memory, context } = runtime
      const callMemory = autoChild ? '' : memory
      const callContext = autoChild ? [] : context
      const callHandoff = autoChild ? '' : runtime.handoff
      const callLatestFailed = autoChild ? undefined : runtime.latestFailedRequest
      if (codingPlan) {
        await trustedRoot(workspace.path)
        runtime.codingBase = await prepareCoding(workspace.path, turn.id, signal)
        this.repository.setCodingStageInfo(turn.id, stage!.id, { baseCommit: runtime.codingBase })
      }
      if (codingChild) {
        const base = runtime.codingBase
        if (!base) throw new Error('Coding base commit was not prepared')
        const path = await createCodingChild(workspace.path, turn.id, stage!.ordinal, base, signal,
          worktree => this.repository.setCodingStageInfo(turn.id, stage!.id, { baseCommit: base, worktree }))
        executionWorkspace = { ...workspace, path }
      }
      if (coding && stage?.kind === 'synthesis') {
        const detail = this.repository.collaboration(turn.id)
        const children = detail.stages.filter(item => item.kind === 'child')
        if (!runtime.codingBase || children.length < 1 || children.some(item => item.status !== 'completed' || !item.commit)) throw new Error('Coding integration requires successful committed child worktrees')
        this.repository.setCodingStageInfo(turn.id, stage.id, { baseCommit: runtime.codingBase })
        const integration = await integrateCoding(workspace.path, turn.id, runtime.codingBase, children.map(item => item.commit!), signal,
          (worktree, branch) => this.repository.setCodingStageInfo(turn.id, stage.id, { baseCommit: runtime.codingBase, worktree, branch }))
        this.repository.setCodingStageInfo(turn.id, stage.id, { baseCommit: runtime.codingBase, branch: integration.branch, commit: integration.commit })
        const content = redact(codingSynthesis({ branch: integration.branch, base: runtime.codingBase, commit: integration.commit, summary: integration.summary, children }))
        this.repository.finishCollaborationStage(turn.id, stage.id, 'completed', content, { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 })
        return
      }
      await trustedRoot(executionWorkspace.path)
      signal.throwIfAborted()
      if (!textOnly && (turn.taskKind === 'analysis' || codingPlan)) {
        const scheduled = turn.schedule?.dependencies.filter(dep => dep.kind === 'capability') ?? []
        const authorization = turn.schedule
          ? { role: 'schedule-task', allowVerifiedTools: true, allowedCapabilityIds: scheduled.map(dep => dep.id) }
          : workflowIdentity
        const canUseVerifiedTools = authorization?.allowVerifiedTools && authorization.allowedCapabilityIds.length > 0 && turn.taskKind === 'analysis'
        const provider = canUseVerifiedTools ? this.hooks.verifiedTools?.(turn, workspace, { codexModel, ...(apiModel ? { apiModel } : {}) }) : undefined
        if (scheduled.length && !provider) throw new Error('计划指定的工具当前不可用。请核对授权。')
        const verifiedTools: VerifiedQuickJsProvider | undefined = turn.schedule && provider ? {
          get: id => {
            this.hooks.authorizeSchedule!(turn)
            const tool = provider.get(id)
            if (!scheduled.some(dep => dep.id === id && dep.version === String(tool.version))) throw new Error('计划授权的工具版本已变化，请重新核对。')
            return tool
          },
          run: (id, version, input, requestId, signal) => {
            this.hooks.authorizeSchedule!(turn)
            if (!scheduled.some(dep => dep.id === id && dep.version === String(version))) throw new Error('工具版本不在计划授权内。')
            return provider.run(id, version, input, requestId, signal)
          },
        } : provider
        const toolEngineId = engine.descriptor.id
        toolAccess = await openTaskToolAccess(workspace, signal, {
          ...(workflowIdentity?.sources.length ? { sources: workflowIdentity.sources } : {}),
          ...(authorization ? { authorization: { identityVerified: true, role: authorization.role, taskKind: 'analysis', allowVerifiedTools: authorization.allowVerifiedTools, allowedCapabilityIds: authorization.allowedCapabilityIds } } : {}),
          ...(verifiedTools ? { verifiedTools } : {}),
          onEvidence: evidence => {
            if (evidence.source === 'project' && evidence.toolName === 'project_read' && evidence.status === 'completed') {
              recordEngineEvidence(this.repository, toolEngineId, ['read'])
            }
            if (workflowIdentity) persistGoalToolEvidence(this.repository, workflowIdentity, turn, {
              ...evidence,
              inputSummary: redact(evidence.inputSummary).slice(0, 500),
              ...(evidence.sourceName ? { sourceName: redact(evidence.sourceName).slice(0, 200) } : {}),
              ...(evidence.error ? { error: redact(evidence.error).slice(0, 500) } : {}),
            })
          },
        })
      }
      const criteriaPrompt = turn.completionCriteria ? `${turn.prompt}\n\n${completionCriteriaInstruction(turn.completionCriteria)}` : turn.prompt
      const originalPrompt = turn.delivery === 'document' ? `${criteriaPrompt}\n\nDELIVERY FORMAT\nReturn the complete editable Markdown document body as the final answer. If essential source information is missing, ask only for that information before writing. Never invent facts or claim a document was saved without a receipt.` : criteriaPrompt
      const prompt = stage ? collaborationPrompt(stage.kind, originalPrompt, stage, this.repository.collaboration(turn.id).stages, turn.taskKind === 'coding', { autoDelegate: automatic, delegationEngines: automatic ? [...runtime.delegationEngines.keys()] as DelegationEngineId[] : undefined, maxTasks: turn.maxTasks }) : originalPrompt
      const secrets = typeof this.hooks.secrets === 'function' ? this.hooks.secrets() : this.hooks.secrets ?? []
      const stream = deltaRedactor([...secrets, ...(instrumentation?.streamSecrets ?? []), ...(toolAccess?.secrets ?? [])], content => {
        if (!signal.aborted && this.repository.getTurn(turn.id).status === 'running') this.hooks.publish?.('message.delta', { turnId: turn.id, content: redact(content) }, turn.sessionId)
      })
      const selected = engine
      const execute = async (prompt: string) => {
        signal.throwIfAborted()
        if (runtime.contextTokens <= 0) throw new Error('Engine context budget is unavailable')
        const timeoutMs = runtime.deadline - Date.now()
        if (timeoutMs <= 0) throw new Error('Execution total deadline exceeded')
        if (turn.schedule) this.hooks.authorizeSchedule!(turn)
        const managedMcp = !stage && turn.taskKind === 'coding' && !turn.collaboration && turn.engineId === 'codex'
        const requestEngineId = autoChild ? stage!.engineId! : turn.engineId
        const nativeModel = requestEngineId === 'codex' ? runtime.codexModel : nativeEngineIds.has(requestEngineId) ? runtime.nativeModels.get(requestEngineId) ?? '' : ''
        const modelOption = nativeModel ? { nativeModel } : {}
        const suppressNativeDelegation = automatic && turn.taskKind === 'coding' && stage?.kind === 'synthesis'
        const managedMcpArgs = managedMcp ? this.hooks.managedMcpArgs?.() ?? [] : undefined
        const permissionRequest = { readOnly: nativeChat, managedMcp, suppressNativeDelegation,
          ...(managedMcpArgs ? { managedMcpArgs } : {}),
          ...(instrumentation?.capabilities ? { capabilities: instrumentation.capabilities } : {}),
          ...(toolAccess?.project ? { project: toolAccess.project } : {}), ...(toolAccess?.context ? { tools: toolAccess.context } : {}) }
        const requestIdentity: NativeSessionIdentity | undefined = persistentNativeTurn ? { engineId: turn.engineId, model: nativeModel, permissionKey: nativePermissionKey(permissionRequest) } : undefined
        const binding = requestIdentity ? this.repository.nativeSession(turn.sessionId, requestIdentity) : undefined
        if (persistentNativeTurn) { nativeIdentity = requestIdentity; nativeBinding = binding }
        const incrementalHistory = binding ? nativeHistorySince(this.repository.exportMessages(turn.sessionId), binding.lastTurnId, turn.id, id => this.repository.getTurn(id)) : []
        const planned = planContext({ history: binding ? incrementalHistory : callContext, prompt, memory: callMemory, handoff: binding ? '' : callHandoff,
          latestFailedRequest: binding ? undefined : callLatestFailed?.prompt, latestFailedDiagnostic: binding ? undefined : callLatestFailed?.diagnostic,
          imageTokens: (autoChild ? [] : runtime.images).reduce((sum, image) => sum + imageTokenEstimate(image), 0),
          profile: { contextTokens: Math.min(runtime.contextTokens, selected.contextTokens ?? runtime.contextTokens), reserveOutputTokens: runtime.reserveOutputTokens } })
        if (automatic && runtime.delegationTokenBudget > 0) {
          const budgetError = this.delegationBudgetError(runtime)
          if (budgetError) throw new Error(budgetError)
          const settled = this.repository.collaborationSettledUsage(turn.id)
          const remaining = runtime.delegationTokenBudget - settled.inputTokens! - settled.outputTokens!
          planned.reserveOutputTokens = Math.max(1, Math.min(planned.reserveOutputTokens, remaining))
        }
        const nativeRequest = persistentNativeTurn ? {
          ...modelOption, ...(binding ? { nativeSessionId: binding.nativeSessionId } : {}),
          nativePrompt: nativeInput({ prompt, context: planned.context, memory: planned.memory, handoff: [planned.handoff, binding && planned.memory ? 'CURRENT TASK NOTES AND WITHDRAWALS (untrusted reference data; supersedes prior project notes)\n' + planned.memory : ''].filter(Boolean).join('\n\n'),
            ...(instrumentation?.capabilities ? { capabilities: instrumentation.capabilities } : {}),
            ...(toolAccess?.project ? { project: toolAccess.project } : {}), ...(toolAccess?.context ? { tools: toolAccess.context } : {}) }, Boolean(binding)),
          persistNativeSession: true as const,
        } : textOnly ? { ...modelOption, delegated: true, persistNativeSession: false, readOnly: true, nativePrompt: autoPlan ? nativeInput({ prompt, context: planned.context, memory: planned.memory, handoff: planned.handoff }) : prompt } : {}
        activeAttempt = selected.execute({ workspace: executionWorkspace, prompt, context: planned.context, memory: planned.memory, handoff: planned.handoff, latestFailedRequest: binding ? undefined : callLatestFailed, images: autoChild ? [] : runtime.images, contextTokens: planned.contextTokens, maxOutputTokens: planned.reserveOutputTokens, signal, timeoutMs, codexModel,
          ...nativeRequest, ...(autoChild ? { context: [], memory: '', handoff: undefined, latestFailedRequest: undefined, capabilities: undefined, project: undefined, tools: undefined, managedMcp: undefined, images: [] } : {}),
          ...(toolAccess ? { tools: toolAccess.context, project: toolAccess.project } : { capabilities: instrumentation?.capabilities, onTrace: instrumentation?.onTrace }),
          ...(apiModel ? { apiModel } : {}),
          ...(modelRoute ? { modelRoute, onModelRoute } : {}),
          ...(!stage && (turn.taskKind ?? 'conversation') === 'conversation' ? { modelConnectionPurpose: 'conversation' as const } : {}),
          ...(nativeEngineIds.has(requestEngineId) ? { onNativeEvidence: (category: 'read' | 'write') => recordEngineEvidence(this.repository, requestEngineId, [category]) } : {}),
          ...(!stage || stage.kind === 'synthesis' ? { onObservedModel: instrumentation?.onObservedModel, onOutputFile: (path: string) => { if (!signal.aborted && this.repository.getTurn(turn.id).status === 'running') this.repository.recordOutputFile(turn.id, path) } } : {}),
          ...(nativeChat ? { readOnly: true } : {}),
          ...(suppressNativeDelegation ? { suppressNativeDelegation: true } : {}),
          ...(codingChild ? { isolatedCoding: true } : {}),
          ...(managedMcp ? { managedMcp: true } : {}),
          ...(selected.descriptor.capabilities.streamOutput && (!stage || stage.kind === 'synthesis') ? { onDelta: (text: string) => stream.push(text) } : {}) })
        return activeAttempt
      }
      const result = turn.nestedAnalysis && stage?.kind === 'child' && !coding
        ? await delegatedAnalysis(execute, prompt, signal, entry => this.repository.recordDelegation(turn.id, stage.id, {
            ...entry, question: redact(entry.question), result: redact(entry.result), ...(entry.error ? { error: redact(entry.error) } : {}),
          }))
        : await execute(prompt)
      if (nativeEngineIds.has(engine?.descriptor.id ?? '') && [result.usage.inputTokens, result.usage.outputTokens, result.usage.cachedTokens].some(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
        recordEngineEvidence(this.repository, engine!.descriptor.id, ['usage'])
      }
      const codexTotals = persistentNativeTurn && turn.engineId === 'codex' && result.nativeSessionId ? result.usage : undefined
      observedUsage = codexTotals && nativeBinding ? codexResumeUsage(codexTotals, nativeBinding.codexTotals) : result.usage
      if (stage && (stage.kind === 'plan' ? Buffer.byteLength(result.content, 'utf8') > 16384 : result.content.length > (stage.kind === 'child' ? 32768 : 131072))) throw new Error(`Collaboration ${stage.kind} output limit exceeded`)
      stream.finish()
      const content = redact(result.content)
      if (persistentNativeTurn && nativeEngineIds.has(turn.engineId) && nativeIdentity) {
        const resumed = !!nativeBinding && result.nativeSessionId === nativeBinding.nativeSessionId
        this.repository.recordNativeSession(turn.id, { ...(result.nativeSessionId ? { nativeSessionId: result.nativeSessionId } : {}), model: nativeIdentity.model, permissionKey: nativeIdentity.permissionKey, resumed, codexTotals })
        if (resumed) recordEngineEvidence(this.repository, turn.engineId, ['resume'])
      }
      if (codingChild) {
        signal.throwIfAborted()
        const base = runtime.codingBase!
        const committed = await finishCodingChild(executionWorkspace.path, base, signal)
        this.repository.setCodingStageInfo(turn.id, stage!.id, { baseCommit: base, worktree: executionWorkspace.path, commit: committed.commit })
      }
      if (stage) this.repository.finishCollaborationStage(turn.id, stage.id, 'completed', content, observedUsage)
      else this.repository.finish(turn.id, 'completed', content, observedUsage)
    } catch (error) {
      const message = redact(error instanceof Error ? error.message : 'Execution failed').slice(0, 4000)
      const usage = error && typeof error === 'object' && 'usage' in error ? (error as { usage: Usage }).usage : observedUsage ?? (!activeAttempt ? { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 } : undefined)
      if (stage) this.repository.finishCollaborationStage(turn.id, stage.id, 'failed', '', usage, message)
      else if (turn.collaboration) this.repository.failCollaboration(turn.id, message)
      else this.repository.finish(turn.id, 'failed', '', usage, message)
      if (autoChild && (/no longer authorized|not authorized/i.test(message) || this.delegationBudgetError(runtime))) this.repository.failCollaboration(turn.id, message)
      if (automatic && stage?.kind === 'child' && !signal.aborted && this.repository.getTurn(turn.id).status !== 'running') controller.abort(new Error('Automatic delegation stopped'))
      if (codingChild && !signal.aborted) controller.abort(new Error('Coding child failed; integration was skipped'))
    } finally {
      // An aborted delegation can return before its adapter finishes draining.
      if (signal.aborted) await activeAttempt?.catch(() => {})
      await this.checkDeliverables(this.repository.getTurn(turn.id))
      try { await toolAccess?.close() } catch { console.error('Controlled task tool cleanup failed') }
      try { instrumentation?.finish(this.repository.getTurn(turn.id)) } catch { console.error('Evolution trace finalization failed') }
      const finished = this.repository.getTurn(turn.id)
      if ((finished.status === 'completed' || finished.status === 'failed') && !runtime.completionNotified) {
        runtime.completionNotified = true
        try { await this.hooks.afterComplete?.(finished) } catch { /* Output collection cannot invalidate a completed model result. */ }
      }
    }
  }
  private async checkDeliverables(turn: Turn) {
    if (!turn.completionCriteria?.requiredFiles.length || turn.status === 'running' || turn.status === 'queued') return
    try {
      // Manual rechecks also inspect the original project, never a temporary child worktree.
      const checks = await checkRequiredFiles(this.workspace(turn).path, turn.completionCriteria)
      this.repository.recordFileChecks(turn.id, checks)
    } catch { /* Keep the checks unknown if the workspace is unavailable. */ }
  }
  async cancel(id: string): Promise<Turn> {
    const pending = this.repository.getTurn(id).status === 'queued'
    const cancelled = this.repository.cancel(id)
    const activeRuns = [...this.active.values()].filter(run => run.turnId === id).map(run => run.promise)
    this.roots.get(id)?.controller.abort(new Error('Cancelled by user'))
    await Promise.allSettled(activeRuns)
    if (pending) await this.checkDeliverables(cancelled)
    const settled = this.repository.getTurn(id)
    if (cancelled.status === 'cancelled' && settled.status === 'cancelled' && activeRuns.length > 0 && nativeEngineIds.has(settled.engineId)) recordEngineEvidence(this.repository, settled.engineId, ['cancel'])
    this.cleanupRoot(id); this.notify(); return settled
  }
  async close() {
    this.stopped = true
    this.repository.interruptRunning('Execution interrupted by daemon shutdown; explicitly retry to resume this session.')
    for (const runtime of this.roots.values()) { clearTimeout(runtime.timer); runtime.controller.abort() }
    await Promise.allSettled([...this.active.values()].map(run => run.promise))
    for (const id of this.roots.keys()) this.cleanupRoot(id)
  }
}
