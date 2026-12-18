export type ToolEvidenceSource = 'project' | 'supplied-source' | 'verified-quickjs'

/** Bounded, durable evidence that a task tool ran and produced a response. */
export interface ToolInvocationEvidence {
  id: string
  source: ToolEvidenceSource
  toolName: string
  status: 'completed' | 'failed'
  at: string
  durationMs: number
  inputSummary: string
  resultBytes: number
  resultSha256: string
  truncated?: boolean
  sourceId?: string
  sourceName?: string
  capabilityId?: string
  name?: string
  version?: number
  hash?: string
  runtime?: 'quickjs'
  invocationId?: string
  error?: string
}

/** A single revocable broker presented to a model for one analysis stage. */
export interface ControlledToolContext {
  instructions: string
  definitions: { name: string; description: string; inputSchema: Record<string, unknown> }[]
  assert?(name: string, args: unknown): void
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<import('./evolution.js').JsonValue>
  mcp?: { command: string; args: string[]; env: Record<string, string> }
}
