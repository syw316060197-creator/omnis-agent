export interface DesktopPreferences {
  /** Keep the local daemon alive after the last workbench window is hidden. */
  closeToTray: boolean
  /** Register OmnisAgent to open at the current user's Windows login. */
  launchAtLogin: boolean
  /** Show native notifications only for live scheduled-turn results. */
  notifications: boolean
}
