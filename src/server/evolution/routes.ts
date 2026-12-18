import type { CapabilityDraft, EvolutionSettings, JsonValue } from '../../shared/evolution.js'
import { HttpError } from '../errors.js'
import type { EvolutionService } from './service.js'
import { keys, object, textValue } from './toolsmith.js'

export async function handleEvolutionRoute(service: EvolutionService, request: { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> }): Promise<{ status: number; body: unknown } | null> {
  const { method, path, query, body } = request
  if (!path.startsWith('/api/evolution')) return null
  object(body, 'body')
  const result = (body: unknown, status = 200) => ({ status, body })
  if (method === 'GET' && path === '/api/evolution') return result(service.overview(query.get('workspaceId') ?? ''))
  if (path === '/api/evolution/settings') {
    if (method === 'GET') return result(service.settings())
    if (method === 'PATCH') return result(service.updateSettings(body as Partial<EvolutionSettings>))
  }
  if (path === '/api/evolution/capabilities' && method === 'POST') return result(await service.create(body as unknown as CapabilityDraft), 201)
  if (path === '/api/evolution/jobs' && method === 'POST') return result(service.createJob(body as any), 201)
  const match = /^\/api\/evolution\/(traces|capabilities|invocations|usage|jobs)\/([^/]+)(?:\/([^/]+))?$/.exec(path)
  if (!match) return null
  const [, collection, encoded, action] = match
  let id: string
  try { id = decodeURIComponent(encoded) } catch { throw new HttpError(400, 'Invalid identifier encoding') }
  textValue(id, 'id', 200)
  if (method === 'GET' && !action && collection === 'traces') return result(service.trace(id))
  if (method === 'GET' && !action && collection === 'capabilities') return result(service.get(id))
  if (method !== 'POST') return null
  if (collection === 'traces' && action === 'feedback') return result(service.feedbackTrace(id, body as any))
  if (collection === 'invocations' && action === 'feedback') { keys(body, ['verdict'], 'feedback'); return result(service.feedbackInvocation(id, body.verdict as any)) }
  if (collection === 'usage' && action === 'feedback') { keys(body, ['verdict'], 'feedback'); return result(service.feedbackUsage(id, body.verdict as any)) }
  if (collection === 'jobs' && (action === 'cancel' || action === 'retry')) { keys(body, [], 'job action'); return result(action === 'cancel' ? await service.cancelJob(id) : service.retryJob(id)) }
  if (collection !== 'capabilities') return null
  if (action === 'review-recipe') return result(await service.reviewRecipe(id, body as any))
  if (action === 'approve-native') return result(await service.approveNative(id, body as any))
  if (action === 'revise') return result(await service.revise(id, body as Partial<CapabilityDraft>))
  if (action === 'replacement') return result(await service.createReplacement(id, body as Partial<CapabilityDraft>), 201)
  if (action === 'rebuild') return result(service.rebuild(id, body as any), 201)
  if (action === 'compare') return result(await service.compare(id, body as any), 201)
  if (action === 'activate-replacement') return result(await service.activateReplacement(id, body as any))
  if (action === 'rollback') return result(await service.rollback(id, body as any))
  if (action === 'melt') { keys(body, ['reason'], 'melt'); return result(await service.melt(id, body.reason as string)) }
  if (action === 'run') { keys(body, ['input', 'clientRequestId'], 'run'); const c = service.get(id); return result(await service.invoke(id, body.input as JsonValue, body.clientRequestId as string, { workspaceId: c.workspaceId, turnId: null, engineId: 'manual', model: 'none' })) }
  if (action === 'validate' || action === 'promote' || action === 'archive' || action === 'restore') { keys(body, [], 'capability action'); return result(await service[action](id)) }
  return null
}
