export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message) }
}
export const unknownUsage = () => ({ inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null })
export function requiredString(value: unknown, name: string, limit = 1000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new HttpError(400, `${name} must contain 1–${limit} characters`)
  return value.trim()
}
