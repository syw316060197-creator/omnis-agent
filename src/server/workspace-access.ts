import { resolve, win32 } from 'node:path'

export type WorkspaceAccessMode = 'shared' | 'exclusive'

/** Registered Windows workspace roots use the same identity regardless of case or separators. */
export function normalizeWorkspaceRoot(root: string): string {
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(root)
  const normalized = (windows ? win32.resolve(root) : resolve(root)).replaceAll('\\', '/').replace(/\/+$/, '')
  return normalized.toLowerCase() || '/'
}
export function workspaceRootsOverlap(a: string, b: string): boolean {
  a = normalizeWorkspaceRoot(a); b = normalizeWorkspaceRoot(b)
  return a === b || a.startsWith(b.endsWith('/') ? b : `${b}/`) || b.startsWith(a.endsWith('/') ? a : `${a}/`)
}

/** Ownership outlives execution slots, including cancelled callbacks still draining. */
export class WorkspaceReservations {
  private owners = new Map<string, { root: string; mode: WorkspaceAccessMode }>()
  get size() { return this.owners.size }
  canReserve(owner: string, root: string, mode: WorkspaceAccessMode, earlierExclusiveWaiters: readonly string[] = []): boolean {
    if (mode === 'shared' && earlierExclusiveWaiters.some(waiter => workspaceRootsOverlap(root, waiter))) return false
    for (const [id, entry] of this.owners) {
      if (id !== owner && (mode === 'exclusive' || entry.mode === 'exclusive') && workspaceRootsOverlap(root, entry.root)) return false
    }
    return true
  }
  reserve(owner: string, root: string, mode: WorkspaceAccessMode): boolean {
    if (!this.canReserve(owner, root, mode)) return false
    this.owners.set(owner, { root: normalizeWorkspaceRoot(root), mode }); return true
  }
  release(owner: string) { this.owners.delete(owner) }
}
