import { HttpError } from './errors.js'
import type { MemoryKnowledge } from './memory-knowledge.js'

interface Request { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> }
export async function handleMemoryKnowledgeRoute(service: MemoryKnowledge, request: Request): Promise<{ status: number; body: unknown } | null> {
  const { method, path, query, body } = request
  if (!path.startsWith('/api/memory-knowledge')) return null
  const result = (value: unknown, status = 200) => ({ status, body: value })
  if (method === 'GET' && path === '/api/memory-knowledge') {
    const workspaceId = query.get('workspaceId')
    if (!workspaceId) throw new HttpError(400, 'workspaceId is required')
    return result(service.overview(workspaceId))
  }
  if (method === 'GET' && path === '/api/memory-knowledge/search') {
    const workspaceId = query.get('workspaceId'), text = query.get('q') ?? '', rawLimit = query.get('limit'), scope = query.get('scope') ?? 'workspace'
    if (!workspaceId) throw new HttpError(400, 'workspaceId is required')
    if (text.length > 256) throw new HttpError(400, 'q cannot exceed 256 characters')
    let limit = 50
    if (rawLimit !== null) { limit = Number(rawLimit); if (!Number.isInteger(limit) || limit < 0 || limit > 50) throw new HttpError(400, 'limit must be an integer from 0 to 50') }
    if (scope !== 'workspace' && scope !== 'personal') throw new HttpError(400, 'scope must be workspace or personal')
    return result(service.search(workspaceId, text, limit, scope))
  }
  if (method === 'GET' && path === '/api/memory-knowledge/recall') {
    const workspaceId = query.get('workspaceId'), sessionId = query.get('sessionId')
    if (!workspaceId || !sessionId) throw new HttpError(400, 'workspaceId and sessionId are required')
    return result(service.taskRecall(workspaceId, sessionId))
  }
  if (method === 'POST' && path === '/api/memory-knowledge/discover') {
    if (typeof body.workspaceId !== 'string' || !body.workspaceId.trim()) throw new HttpError(400, 'workspaceId is required')
    if (Object.keys(body).some(key => key !== 'workspaceId')) throw new HttpError(400, 'discover accepts only workspaceId')
    return result(service.discover(body.workspaceId))
  }
  let governance = path.match(/^\/api\/memory-knowledge\/memories\/([^/]+)\/(history|correct|forget|restore|undo)$/)
  if (governance) {
    let id: string
    try { id = decodeURIComponent(governance[1]!) } catch { throw new HttpError(400, 'Invalid memory ID encoding') }
    if (!id.trim() || id.length > 200) throw new HttpError(400, 'Invalid memory ID')
    const action = governance[2]!
    if (action === 'history' && method === 'GET') {
      const workspace = query.get('workspaceId'), scope = query.get('scope') ?? 'workspace'
      if (!workspace) throw new HttpError(400, 'workspaceId is required')
      if (scope !== 'workspace' && scope !== 'personal') throw new HttpError(400, 'scope must be workspace or personal')
      return result(service.history(workspace, id, scope))
    }
    if (method === 'POST' && action !== 'history') return result(service[action as 'correct' | 'forget' | 'restore' | 'undo'](id, body))
  }
  let match = path.match(/^\/api\/memory-knowledge\/memories\/([^/]+)$/)
  if (method === 'PATCH' && match) {
    let id: string
    try { id = decodeURIComponent(match[1]!) } catch { throw new HttpError(400, 'Invalid memory ID encoding') }
    if (!id.trim() || id.length > 200) throw new HttpError(400, 'Invalid memory ID')
    return result(service.curate(id, body))
  }
  match = path.match(/^\/api\/memory-knowledge\/recall\/([^/]+)\/([^/]+)$/)
  if (method === 'PATCH' && match) {
    let sessionId: string, memoryId: string
    try { sessionId = decodeURIComponent(match[1]!); memoryId = decodeURIComponent(match[2]!) } catch { throw new HttpError(400, 'Invalid task recall ID encoding') }
    if (!sessionId.trim() || sessionId.length > 200 || !memoryId.trim() || memoryId.length > 200) throw new HttpError(400, 'Invalid task recall ID')
    const { workspaceId, ...changes } = body
    if (Object.keys(body).some(key => !['workspaceId', 'excluded', 'includePersonal', 'correction'].includes(key))) throw new HttpError(400, 'task recall contains an unknown field')
    if (typeof workspaceId !== 'string' || !workspaceId.trim()) throw new HttpError(400, 'workspaceId is required')
    return result(service.setTaskRecall(workspaceId, sessionId, memoryId, changes))
  }
  match = path.match(/^\/api\/memory-knowledge\/candidates\/([^/]+)\/review$/)
  if (method === 'POST' && match) {
    let id: string
    try { id = decodeURIComponent(match[1]!) } catch { throw new HttpError(400, 'Invalid candidate ID encoding') }
    if (!id.trim() || id.length > 200) throw new HttpError(400, 'Invalid candidate ID')
    return result(await service.review(id, body))
  }
  throw new HttpError(404, 'Memory knowledge route not found')
}
