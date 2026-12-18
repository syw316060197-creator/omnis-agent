import type { ModelConfigStore } from './model-config.js'
import { HttpError } from './errors.js'

export async function handleModelConfigRoute(store: ModelConfigStore, { method, path, body }: { method: string; path: string; body: unknown }): Promise<{ body: unknown; status?: number } | null> {
  if (path === '/api/model-config') {
    if (method === 'GET') return { body: store.view() }
    if (method === 'PATCH') return { body: await store.configure(body) }
  }
  if (path === '/api/model-config/profiles' && method === 'POST') return { body: await store.create(body), status: 201 }
  if (path === '/api/model-config/models' && method === 'POST') return { body: await store.probe(body) }
  if (path === '/api/model-config/check-generation' && method === 'POST') return { body: await store.checkGeneration(body) }
  if (path === '/api/model-config/test-connection' && method === 'POST') return { body: await store.testConnection(body) }
  const match = /^\/api\/model-config\/profiles\/([^/]+)$/.exec(path)
  if (!match || !['PATCH', 'DELETE'].includes(method)) return null
  let id: string
  try { id = decodeURIComponent(match[1]) } catch { throw new HttpError(400, 'Invalid model profile identifier encoding') }
  if (!id || id.length > 100) throw new HttpError(400, 'Invalid model profile identifier')
  if (method === 'PATCH') return { body: await store.update(id, body) }
  return { body: await store.remove(id) }
}
