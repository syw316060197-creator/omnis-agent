import type { TurnStatus, Usage } from './types.js'

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export interface InputSchema {
  type: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null'
  properties?: Record<string, InputSchema>; required?: string[]; additionalProperties?: boolean
  items?: InputSchema; enum?: JsonValue[]; minimum?: number; maximum?: number
  minLength?: number; maxLength?: number; minItems?: number; maxItems?: number
  description?: string
}
export interface TraceStep { id?: string; succeeded?: boolean; kind: 'command' | 'file' | 'tool' | 'message'; label: string; output?: string; exitCode?: number | null; durationMs?: number | null; at: string }
export interface TraceSample { input: JsonValue; expected: JsonValue }
export interface ExecutionTrace {
  id: string; turnId: string; sessionId: string; workspaceId: string; prompt: string; engineId: string; model: string
  status: TurnStatus; startedAt: string; completedAt: string | null; durationMs: number | null; usage: Usage
  capture: 'observed' | 'partial' | 'unavailable'; steps: TraceStep[]
  feedback: 'unrated' | 'accepted' | 'corrected'; family: string; sample: TraceSample | null
  offeredCapabilityIds: string[]; error: string | null
  rootTaskId?: string; attemptId?: string; taskKind?: string; modelProvenance?: ModelProvenance; outcome?: 'partial'
}
export interface CapabilityTest { id: string; name: string; input: JsonValue; expected: JsonValue; provenance: 'user' | 'trace'; traceId?: string }
export interface TestOutcome { testId: string; passed: boolean; actual?: JsonValue; error?: string; durationMs: number }
export type CapabilityRuntime = 'quickjs' | 'uv-python'
export interface NativeApproval { version: number; hash: string; approvedAt: string; uvVersion: string; pythonVersion: string }
export interface CapabilityRuntimeInfo {
  runtime: CapabilityRuntime; hostFilesystem: boolean; hostNetwork: boolean
  sourceBytes: number; inputBytes: number; outputBytes: number; timeoutMs: number
  uvVersion?: string; pythonVersion?: string
}
export interface ValidationReport { hash: string; at: string; passed: boolean; results: TestOutcome[]; historicalSamples: number; runtime: 'quickjs-wasm' | 'uv-python' }
export interface Metric { count: number; total: number; rate: number | null }
export type ModelProvenance = 'observed' | 'configured' | 'unknown'
export interface HealthCohort { engineId: string; model: string; failures: Metric; corrections: Metric; bypasses: Metric; modelProvenance?: ModelProvenance }
export interface CapabilityPolicy { version: number; hash: string; engineId?: string; model?: string; taskKind?: string; state: 'paused' | 'replaced' | 'allowed'; reason: string; at: string; replacementId?: string; comparisonId?: string; rollbackEligible?: boolean }
export interface ReuseStatistics { since: string; until: string; recommendedTasks: number; readTasks: number; adoptedTasks: number; independentTasks: number; skippedTasks: number; retryAttempts: number; manualRuns: number; validationRuns: number; comparisonRuns: number; noFeedbackTasks: number; failures: Metric; corrections: Metric; checks: Metric; savings: null }
export interface UsageEvidence { kind: 'step' | 'artifact'; id: string }
export interface CapabilityUsage extends CapabilityCallContext { id: string; capabilityId: string; version: number; kind: 'recommended' | 'read' | 'adopted' | 'bypass'; at: string; evidence?: UsageEvidence; feedback?: 'accepted' | 'corrected' | 'unrated'; feedbackAt?: string }
export interface ComparisonResult { passed: boolean | null; output?: JsonValue; error?: string; durationMs: number | null; usage?: Usage; source: 'execution' | 'historical' | 'unavailable' }
export interface CapabilityComparison { id: string; workspaceId: string; candidateId: string; candidateVersion: number; candidateHash: string; baselineId: string; baselineVersion: number; baselineHash: string; at: string; engineId: string | null; model: string | null; modelProvenance: ModelProvenance; verdict: 'improved' | 'equivalent' | 'regressed' | 'insufficient'; reason: string; evidenceDigest: string; samples: { testId: string; inputHash: string; candidate: ComparisonResult; baseline: ComparisonResult; direct: ComparisonResult }[] }
export interface CapabilitySwitch { id: string; at: string; kind: 'activate' | 'rollback'; fromId: string; toId: string; reason: string; comparisonId: string; engineId?: string; model?: string; taskKind?: string }
export interface Capability {
  id: string; workspaceId: string; name: string; summary: string; kind: 'skill' | 'tool'; status: 'draft' | 'active' | 'melted' | 'archived'
  version: number; parentId: string | null; traceIds: string[]; family: string
  skillMarkdown: string; source: string; inputSchema: InputSchema; tests: CapabilityTest[]; hash: string
  validation: ValidationReport | null; createdAt: string; updatedAt: string; lastUsedAt: string | null
  reason: string | null; sourcePath: string; stale: boolean; health: HealthCohort[]
  /** Missing runtime preserves legacy QuickJS artifacts and hashes. */
  runtime?: CapabilityRuntime; nativeApproval?: NativeApproval; runtimeInfo?: CapabilityRuntimeInfo
  modelPolicies?: CapabilityPolicy[]; replacesId?: string; replacesVersion?: number; sourceIds?: string[]; originalTaskId?: string
}
export interface CapabilitySummary { id: string; name: string; summary: string; kind: 'skill' | 'tool'; status: Capability['status']; version: number; runtime?: CapabilityRuntime }
export interface CapabilityDetail extends Capability { history: { version: number; hash: string; status: Capability['status']; createdAt: string; reason: string | null }[]; invocations: ToolInvocation[]; usage?: CapabilityUsage[]; reuse?: ReuseStatistics; comparisons?: CapabilityComparison[]; switches?: CapabilitySwitch[] }
export interface CapabilityDraft {
  workspaceId: string; name: string; summary: string; kind: 'skill' | 'tool'; skillMarkdown: string
  source?: string; inputSchema?: InputSchema; traceIds?: string[]; parentId?: string | null; family?: string
  tests?: { name: string; input: JsonValue; expected: JsonValue }[]
  runtime?: CapabilityRuntime
  sourceIds?: string[]; originalTaskId?: string
}
export interface ToolInvocation {
  id: string; capabilityId: string; version: number; workspaceId: string; turnId: string | null; clientRequestId: string
  engineId: string; model: string; input: JsonValue; output: JsonValue | null; status: 'completed' | 'failed'
  error: string | null; durationMs: number; createdAt: string; feedback: 'unrated' | 'accepted' | 'corrected'
  rootTaskId?: string; attemptId?: string; retryOf?: string; taskKind?: string; modelProvenance?: ModelProvenance; feedbackAt?: string; hash?: string
  evidence?: UsageEvidence
}
export interface EvolutionSettings {
  autoForge: boolean; autoPromote: boolean; toolsmithEngine: 'codex' | 'openai'
  minAcceptedTraces: number; minKnownTokens: number; maxJobsPerDay: number; staleDays: number
}
export interface ForgeJob {
  id: string; workspaceId: string; kind: 'skill' | 'tool'; traceIds: string[]; parentId: string | null
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  engineId: string; createdAt: string; startedAt: string | null; completedAt: string | null
  capabilityId: string | null; error: string | null; usage: Usage
  runtime?: CapabilityRuntime; phase?: 'generate' | 'validate'; generationDurationMs?: number | null; validationDurationMs?: number | null
  replacesId?: string; evidenceDigest?: string; sourceDigest?: string
}
export interface EvolutionOverview { traces: ExecutionTrace[]; capabilities: Capability[]; jobs: ForgeJob[]; settings: EvolutionSettings; runtime: 'quickjs-wasm' }
export interface SandboxResult { output: JsonValue; durationMs: number }
export interface ForgeDocument { name: string; summary: string; skillMarkdown: string; source?: string; inputSchema?: InputSchema; runtime?: CapabilityRuntime }
export interface ForgeRequest { baseline?: Pick<Capability, 'id' | 'name' | 'version' | 'hash' | 'source' | 'inputSchema' | 'runtime'>; kind: 'skill' | 'tool'; traces: ExecutionTrace[]; parent: Capability | null; engineId: string; signal: AbortSignal; runtime?: CapabilityRuntime }
export interface ForgeResult { document: ForgeDocument; usage: Usage }
export interface CapabilityCallContext { workspaceId: string; turnId: string | null; engineId: string; model: string; rootTaskId?: string; attemptId?: string; retryOf?: string; taskKind?: string; modelProvenance?: ModelProvenance }
export type CapabilityToolName = 'capability_search' | 'capability_invoke' | 'capabilities_list' | 'capabilities_read' | 'capabilities_run' | 'capabilities_bypass' | 'capabilities_scratch'
export interface CapabilityToolDefinition { name: CapabilityToolName; description: string; inputSchema: Record<string, unknown> }
export interface EngineCapabilityContext {
  /** Bounded task-specific hints appended after the request, never in the system prefix. */
  catalog: string
  call(name: CapabilityToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<JsonValue>
  mcp?: { command: string; args: string[]; env: Record<string, string> }
}
