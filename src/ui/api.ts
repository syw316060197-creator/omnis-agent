export class ApiError extends Error { constructor(message: string, public status: number) { super(message); this.name = 'ApiError' } }
export async function api<T>(path: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: options.method ?? 'GET', credentials: 'same-origin', cache: 'no-store', signal: options.signal ?? AbortSignal.timeout(15000),
    headers: { Accept: 'application/json', ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
  if (!response.ok) {
    const failure = await response.json().catch(() => null) as { error?: string } | null
    throw new ApiError(failure?.error ?? `请求失败（${response.status}）`, response.status)
  }
  return response.json() as Promise<T>
}
export const errorText = (error: unknown): string => error instanceof Error ? error.message : '请求未完成，请重试。'
