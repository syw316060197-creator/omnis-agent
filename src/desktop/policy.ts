import type { BrowserBounds } from '../shared/types.js'

export function previewUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192) throw new Error('Invalid preview URL')
  let url: URL
  try { url = new URL(value.trim()) } catch { throw new Error('Invalid preview URL') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only HTTP and HTTPS URLs are allowed')
  if (url.username || url.password) throw new Error('URL credentials are not allowed')
  return url.href
}

export function workbenchNavigationAllowed(value: string, origin: string): boolean {
  try {
    const url = new URL(value)
    if (url.origin !== origin || url.username || url.password ||
      !['/', '/index.html', '/capabilities', '/guide'].includes(url.pathname)) return false
    const seen = new Set<string>()
    for (const [key, value] of url.searchParams) {
      if ((key !== 'workspace' && !(key === 'capability' && url.pathname === '/capabilities')) ||
        seen.has(key) || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) return false
      seen.add(key)
    }
    return true
  } catch { return false }
}

export function assertTrustedSender(sender: { senderId: number; frameUrl: string; isMainFrame: boolean }, trustedId: number, origin: string): void {
  if (sender.senderId !== trustedId || !sender.isMainFrame || !workbenchNavigationAllowed(sender.frameUrl, origin)) {
    throw new Error('Unauthorized IPC sender: a trusted workbench main frame is required')
  }
}

export function normalizePreviewBounds(value: unknown, viewport: { width: number; height: number }): BrowserBounds {
  if (!value || typeof value !== 'object') throw new Error('Invalid preview bounds')
  const { x, y, width, height } = value as BrowserBounds
  if (![x, y, width, height, viewport.width, viewport.height].every(item => typeof item === 'number' && Number.isFinite(item)) ||
    x < 0 || y < 0 || x >= viewport.width || y >= viewport.height || width < 1 || height < 1 ||
    width > 32768 || height > 32768 || viewport.width < 1 || viewport.height < 1) {
    throw new Error('Preview rectangle is outside the permitted bounds')
  }
  const left = Math.floor(x)
  const top = Math.floor(y)
  return { x: left, y: top, width: Math.floor(Math.min(width, viewport.width - left)), height: Math.floor(Math.min(height, viewport.height - top)) }
}
