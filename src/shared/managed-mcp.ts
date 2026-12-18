export interface ManagedMcpEntry {
  id: string
  name: string
  command: string
  args: string[]
  version: number
  enabled: boolean
  approvedVersion: number | null
  createdAt: string
  updatedAt: string
}

export type ManagedMcpDraft = Pick<ManagedMcpEntry, 'name' | 'command' | 'args'>
