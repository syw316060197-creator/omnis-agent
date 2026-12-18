import { BrowserWindow, session, WebContentsView } from 'electron'
import type { BrowserBounds, BrowserControlRef } from '../shared/types.js'
import { normalizePreviewBounds, previewUrl } from './policy.js'
import { PreviewNavigation } from './preview-navigation.js'
import { BrowserActions, ElectronBrowserActionHost } from './browser-actions.js'

export class PreviewController {
  private view: WebContentsView | undefined
  private navigation: PreviewNavigation | undefined
  private bounds: BrowserBounds | undefined
  private actions: BrowserActions | undefined

  constructor(private readonly window: BrowserWindow) {}

  private viewport() {
    const [width, height] = this.window.getContentSize()
    return { width, height }
  }

  private createView(): WebContentsView {
    const isolatedSession = session.fromPartition('omnis-preview', { cache: false })
    isolatedSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    isolatedSession.setPermissionCheckHandler(() => false)
    // One in-memory partition is reused; hiding still destroys the renderer process.
    if (isolatedSession.listenerCount('will-download') === 0) isolatedSession.on('will-download', event => event.preventDefault())
    const view = new WebContentsView({ webPreferences: {
      session: isolatedSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: false, webSecurity: true, allowRunningInsecureContent: false,
      webviewTag: false, spellcheck: false, safeDialogs: true,
    } })
    view.setBackgroundColor('#ffffff')
    const allowed = (url: string) => { try { previewUrl(url); return true } catch { return false } }
    view.webContents.on('will-navigate', event => { if (!allowed(event.url)) event.preventDefault() })
    view.webContents.on('will-redirect', event => { if (!allowed(event.url)) event.preventDefault() })
    view.webContents.on('will-frame-navigate', event => {
      if (!allowed(event.url) && event.url !== 'about:blank') event.preventDefault()
    })
    view.webContents.on('will-attach-webview', event => event.preventDefault())
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    this.window.contentView.addChildView(view)
    this.view = view
    this.navigation = new PreviewNavigation(view.webContents)
    this.actions = new BrowserActions(new ElectronBrowserActionHost(view.webContents, () => {
      const rectangle = view.getBounds()
      return { width: rectangle.width, height: rectangle.height }
    }))
    return view
  }

  async navigate(value: unknown, bounds: unknown): Promise<{ url: string }> {
    const url = previewUrl(value)
    const rectangle = normalizePreviewBounds(bounds, this.viewport())
    const view = this.view ?? this.createView()
    this.bounds = rectangle
    view.setBounds(rectangle)
    return this.navigation!.navigate(url)
  }

  resize(): void {
    if (!this.view || !this.bounds) return
    try {
      this.bounds = normalizePreviewBounds(this.bounds, this.viewport())
      this.view.setBounds(this.bounds)
    } catch { this.hide() }
  }

  hide(): void {
    const view = this.view
    this.view = undefined
    this.bounds = undefined
    this.navigation?.reset()
    this.navigation = undefined
    this.actions = undefined
    if (!view) return
    if (!this.window.isDestroyed()) this.window.contentView.removeChildView(view)
    if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false })
  }

  private contents() {
    if (!this.view || this.view.webContents.isDestroyed()) throw new Error('Open the browser preview first')
    return this.view.webContents
  }

  back(): void {
    const contents = this.contents()
    if (contents.navigationHistory.canGoBack()) {
      this.navigation?.reset()
      contents.navigationHistory.goBack()
    }
  }

  async browserControls(): Promise<BrowserControlRef[]> {
    this.contents()
    return this.actions!.controls()
  }

  async browserClick(control: unknown): Promise<void> {
    this.contents()
    await this.actions!.click(control as BrowserControlRef)
  }

  async browserType(control: unknown, text: unknown): Promise<void> {
    this.contents()
    await this.actions!.type(control as BrowserControlRef, text)
  }

  async browserScroll(direction: unknown): Promise<void> {
    this.contents()
    if (direction !== 'up' && direction !== 'down') throw new Error('Invalid scroll direction')
    await this.actions!.scroll(direction)
  }

  async reload(): Promise<void> {
    const contents = this.contents()
    await this.navigation!.navigate(previewUrl(contents.getURL()), true)
  }

  async screenshot(): Promise<{ dataUrl: string }> {
    const image = await this.contents().capturePage()
    if (image.isEmpty()) throw new Error('The preview has no visible pixels to capture')
    const bytes = image.toPNG()
    if (bytes.byteLength > 20 * 1024 * 1024) throw new Error('The screenshot is too large; reduce the preview size')
    return { dataUrl: `data:image/png;base64,${bytes.toString('base64')}` }
  }

  async inspect(): Promise<{ url: string; title: string; text: string }> {
    const contents = this.contents()
    let timer: NodeJS.Timeout | undefined
    try {
      const result: unknown = await Promise.race([
        contents.executeJavaScriptInIsolatedWorld(999, [{ code: '({ title: document.title.slice(0, 512), text: (document.body?.innerText || "").slice(0, 12000) })' }]),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('The preview took too long to inspect')), 4000) }),
      ])
      const fields = result as { title?: unknown; text?: unknown } | null
      return { url: contents.getURL(), title: typeof fields?.title === 'string' ? fields.title.slice(0, 512) : '', text: typeof fields?.text === 'string' ? fields.text.slice(0, 12000) : '' }
    } finally { if (timer) clearTimeout(timer) }
  }
}
