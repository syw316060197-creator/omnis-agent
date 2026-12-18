import type { DesktopPreferences } from '../shared/desktop.js'
export type { DesktopPreferences } from '../shared/desktop.js'

export const DEFAULT_DESKTOP_PREFERENCES: DesktopPreferences = Object.freeze({ closeToTray: false, launchAtLogin: false, notifications: false })

export interface DesktopPreferenceStore {
  load(): Promise<unknown>
  save(value: DesktopPreferences): Promise<void>
}

export interface DesktopLifecycleEffects {
  setLaunchAtLogin(enabled: boolean): void
  setTrayEnabled(enabled: boolean): void | Promise<void>
  setNotifications(enabled: boolean): void
  hideWindow(): void
  showWindow(): void
  notify(title: string, body: string): void
  quit(): void
}

export function normalizeDesktopPreferences(value: unknown): DesktopPreferences {
  const object = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  return { closeToTray: object.closeToTray === true, launchAtLogin: object.launchAtLogin === true, notifications: object.notifications === true }
}

export function parseDesktopPreferenceUpdate(value: unknown): Partial<DesktopPreferences> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Desktop settings must be an object')
  const record = value as Record<string, unknown>, fields = Object.keys(record)
  if (fields.some(field => !['closeToTray', 'launchAtLogin', 'notifications'].includes(field)) || fields.some(field => typeof record[field] !== 'boolean')) {
    throw new Error('Desktop settings contain an unsupported value; use boolean opt-ins')
  }
  return record as Partial<DesktopPreferences>
}

export function readScheduledNotification(event: unknown): { title: string; body: string } | null {
  if (!event || typeof event !== 'object') return null
  const candidate = event as { type?: unknown; payload?: unknown }
  if ((candidate.type === 'schedule.reminder' || candidate.type === 'schedule.issue') && candidate.payload && typeof candidate.payload === 'object') {
    const payload = candidate.payload as { title?: unknown; message?: unknown; occurrenceId?: unknown }
    if (typeof payload.title !== 'string' || !payload.title.trim() || typeof payload.message !== 'string' || !payload.message.trim() || typeof payload.occurrenceId !== 'string' || !payload.occurrenceId.startsWith('schedule:')) return null
    return { title: (candidate.type === 'schedule.issue' ? '计划需处理：' : '') + payload.title.slice(0, 120), body: payload.message.slice(0, 500) }
  }
  if (candidate.type !== 'turn.updated' || !candidate.payload || typeof candidate.payload !== 'object') return null
  const turn = candidate.payload as { clientRequestId?: unknown; status?: unknown }
  if (typeof turn.clientRequestId !== 'string' || !turn.clientRequestId.startsWith('schedule:')) return null
  const labels: Record<string, string> = { completed: '已完成', failed: '失败', interrupted: '已中断', cancelled: '已取消' }
  const status = typeof turn.status === 'string' ? labels[turn.status] : undefined
  return status ? { title: `定时任务${status}`, body: '打开 OmnisAgent 查看任务结果。' } : null
}

export class DesktopLifecycle {
  private preferences = { ...DEFAULT_DESKTOP_PREFERENCES }
  private notified = new Set<string>()
  constructor(private readonly store: DesktopPreferenceStore, private readonly effects: DesktopLifecycleEffects) {}

  async initialize(): Promise<DesktopPreferences> {
    this.preferences = normalizeDesktopPreferences(await this.store.load())
    if (this.preferences.closeToTray) await this.effects.setTrayEnabled(true)
    if (this.preferences.launchAtLogin) this.effects.setLaunchAtLogin(true)
    if (this.preferences.notifications) this.effects.setNotifications(true)
    return this.getPreferences()
  }

  getPreferences(): DesktopPreferences { return { ...this.preferences } }

  async update(update: Partial<DesktopPreferences>): Promise<DesktopPreferences> {
    const next = normalizeDesktopPreferences({ ...this.preferences, ...update })
    await this.store.save(next)
    const previous = this.preferences
    this.preferences = next
    try {
      if (next.closeToTray !== previous.closeToTray) await this.effects.setTrayEnabled(next.closeToTray)
      if (next.launchAtLogin !== previous.launchAtLogin) this.effects.setLaunchAtLogin(next.launchAtLogin)
      if (next.notifications !== previous.notifications) this.effects.setNotifications(next.notifications)
    } catch (error) {
      this.preferences = previous
      await this.store.save(previous).catch(() => {})
      if (next.closeToTray !== previous.closeToTray) await Promise.resolve(this.effects.setTrayEnabled(previous.closeToTray)).catch(() => {})
      if (next.launchAtLogin !== previous.launchAtLogin) { try { this.effects.setLaunchAtLogin(previous.launchAtLogin) } catch { /* Keep the original update failure visible. */ } }
      if (next.notifications !== previous.notifications) { try { this.effects.setNotifications(previous.notifications) } catch { /* Keep the original update failure visible. */ } }
      throw error
    }
    return this.getPreferences()
  }

  closeWindow(): 'hidden' | 'quit' {
    if (this.preferences.closeToTray) { this.effects.hideWindow(); return 'hidden' }
    return 'quit'
  }

  showWindow(): void { this.effects.showWindow() }

  async explicitExit(): Promise<void> {
    await this.effects.setTrayEnabled(false)
    this.effects.quit()
  }

  notifyEvent(event: unknown): void {
    const notification = this.preferences.notifications ? readScheduledNotification(event) : null
    if (!notification) return
    const candidate = event as { type: string; payload: { occurrenceId?: string; clientRequestId?: string } }
    const identity = candidate.type === 'turn.updated' ? 'turn:' + candidate.payload.clientRequestId : candidate.type + ':' + candidate.payload.occurrenceId
    if (this.notified.has(identity)) return
    this.effects.notify(notification.title, notification.body)
    this.notified.add(identity)
    if (this.notified.size > 2048) this.notified.delete(this.notified.values().next().value!)
  }
}
