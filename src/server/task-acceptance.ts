import { lstat, readlink, realpath, stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { CompletionCriteria, RequiredFileCheck } from '../shared/types.js'
import { HttpError } from './errors.js'
import { inside, trustedRoot } from './files.js'

export function completionCriteriaInstruction(criteria: CompletionCriteria): string {
  const lines = [
    'TASK COMPLETION CRITERIA (user-provided requirements; follow them as task requirements):',
    ...(criteria.text ? [`Text criteria: ${criteria.text}`] : []),
    ...(criteria.requiredFiles.length ? [`Required workspace-relative files: ${criteria.requiredFiles.join(', ')}`, 'The server checks only whether each required path resolves to a regular file inside the workspace. File existence does not prove its contents are correct.'] : []),
  ]
  return lines.join('\n')
}

export async function checkRequiredFiles(workspaceRoot: string, criteria: CompletionCriteria): Promise<RequiredFileCheck[]> {
  const root = await trustedRoot(workspaceRoot)
  const checks: RequiredFileCheck[] = []
  for (const path of criteria.requiredFiles) {
    try {
      let target = root
      for (const segment of path.split('/')) {
        const candidate = resolve(target, segment)
        const linkInfo = await lstat(candidate)
        if (linkInfo.isSymbolicLink()) {
          const linkTarget = resolve(dirname(candidate), await readlink(candidate))
          if (!inside(root, linkTarget)) { checks.push({ path, status: 'unsafe' }); target = ''; break }
        }
        const canonical = await realpath(candidate)
        if (!inside(root, canonical)) { checks.push({ path, status: 'unsafe' }); target = ''; break }
        target = canonical
      }
      if (!target) continue
      const info = await stat(target)
      const confirmed = await realpath(target)
      checks.push({ path, status: !info.isFile() ? 'not-file' : !inside(root, confirmed) || confirmed !== target ? 'unsafe' : 'present' })
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) checks.push({ path, status: 'missing' })
      else if (error instanceof HttpError && (error.status === 403 || error.status === 400)) checks.push({ path, status: 'unsafe' })
      else if (error && typeof error === 'object' && (('code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')))) checks.push({ path, status: error.code === 'ENOTDIR' ? 'not-file' : 'missing' })
      else throw error
    }
  }
  return checks
}

export function validateAcceptanceRequest(value: unknown): { status: 'accepted' | 'rejected'; note: string | null } {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'status' && key !== 'note')) throw new HttpError(400, 'Acceptance body may contain only status and note')
  const body = value as Record<string, unknown>
  if (body.status !== 'accepted' && body.status !== 'rejected') throw new HttpError(400, 'status must be accepted or rejected')
  if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 4000)) throw new HttpError(400, 'note must contain at most 4000 characters')
  return { status: body.status, note: typeof body.note === 'string' ? body.note.trim() || null : null }
}
