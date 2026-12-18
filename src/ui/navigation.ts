import type { DesktopBridge } from '../shared/types'
import { safeWebUrl } from './state'

export interface WorkbenchRoute { view: 'chat' | 'capabilities' | 'guide'; workspaceId?: string; capabilityId?: string }
export function parseWorkbenchRoute(pathname: string, search: string): WorkbenchRoute {
  const path = pathname.replace(/\/+$/, '')
  const view = path === '/guide' ? 'guide' : path === '/capabilities' ? 'capabilities' : 'chat'
  const query = new URLSearchParams(search)
  const workspaceId = query.get('workspace')
  const capabilityId = view === 'capabilities' && query.get('capability')
  return { view, ...(workspaceId && { workspaceId }), ...(capabilityId && { capabilityId }) }
}
export function workbenchPath(route: WorkbenchRoute): string {
  const query = new URLSearchParams()
  if (route.workspaceId) query.set('workspace', route.workspaceId)
  if (route.view === 'capabilities' && route.capabilityId) query.set('capability', route.capabilityId)
  const path = route.view === 'chat' ? '/' : '/' + route.view
  return query.size ? path + '?' + query : path
}

export async function activateWebLink(event: Pick<Event, 'preventDefault'>, href: string, bridge?: Pick<DesktopBridge, 'openExternal'>): Promise<void> {
  const target = safeWebUrl(href)
  if (!target) { event.preventDefault(); throw new Error('只能打开不包含登录凭据的 HTTP 或 HTTPS 链接。') }
  if (!bridge) return
  event.preventDefault()
  await bridge.openExternal(target)
}
