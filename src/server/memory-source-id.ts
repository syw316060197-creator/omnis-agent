import { createHash } from 'node:crypto'

export interface MemoryEvidenceIdentity {
  workspaceId: string; memoryId: string; layer: string; text: string
  sourceMessageId: string | null; sourceSnapshot?: string; sourceRevisionId?: string
}

/** The same fact version has one identity in direct recipes and workflow learning. */
export function memoryEvidenceSourceId(entry: MemoryEvidenceIdentity): string {
  const version = [entry.workspaceId, entry.memoryId, entry.layer, entry.sourceMessageId, entry.sourceSnapshot ?? '', entry.sourceRevisionId ?? '', entry.text]
  return `memory-source-${createHash('sha256').update(JSON.stringify(version)).digest('hex')}`
}
