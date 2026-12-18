import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, session, shell, Tray, type IpcMainInvokeEvent } from 'electron'
import { networkInterfaces } from 'node:os'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectOrStartDaemon, daemonConfig, type DaemonConnection } from './daemon.js'
import { DesktopLifecycle, parseDesktopPreferenceUpdate, type DesktopLifecycleEffects, type DesktopPreferenceStore } from './lifecycle.js'
import { watchScheduleEvents } from './schedule-event-feed.js'
import { assertTrustedSender, previewUrl, workbenchNavigationAllowed } from './policy.js'
import { PreviewController } from './preview.js'
import { WindowsDesktopAutomation, PowerShellWindowsAutomationRunner, DesktopWindowRegistry } from './windows-automation.js'

const directory = dirname(fileURLToPath(import.meta.url))
let window: BrowserWindow | undefined
let preview: PreviewController | undefined
const desktopAutomation = new WindowsDesktopAutomation(new PowerShellWindowsAutomationRunner(), async detail => {
  if (!window || window.isDestroyed()) return false
  const answer = await dialog.showMessageBox(window, {
    type: 'warning', title: '确认本机操作', message: '允许对所选窗口执行这一次操作？',
    detail, buttons: ['取消', '允许这一次'], defaultId: 0, cancelId: 0, noLink: true,
  })
  return answer.response === 1
})
const desktopWindowRegistry = new DesktopWindowRegistry()
let daemon: DaemonConnection | undefined
let lifecycle: DesktopLifecycle | undefined
let tray: Tray | undefined
let trayGeneration = 0
let eventFeed: AbortController | undefined
let quitting = false
let quitReady = false

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error) }

function trusted(event: IpcMainInvokeEvent): void {
  if (!window || window.isDestroyed() || !daemon) throw new Error('The workbench is unavailable')
  assertTrustedSender({ senderId: event.sender.id, frameUrl: event.senderFrame?.url ?? '',
    isMainFrame: event.senderFrame !== null && event.senderFrame === window.webContents.mainFrame }, window.webContents.id, daemon.url)
}

function preferencesStore(userData: string): DesktopPreferenceStore {
  const filename = join(userData, 'desktop-preferences.json')
  return {
    async load() {
      try { return JSON.parse(await readFile(filename, 'utf8')) as unknown }
      catch { return null }
    },
    async save(value) {
      await mkdir(userData, { recursive: true })
      await writeFile(filename, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 })
    },
  }
}

function showWorkbench(): void {
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show(); window.focus()
}

async function setTrayEnabled(enabled: boolean): Promise<void> {
  const generation = ++trayGeneration
  if (!enabled) { tray?.destroy(); tray = undefined; return }
  if (tray && !tray.isDestroyed()) return
  const icon = await app.getFileIcon(process.execPath, { size: 'small' })
  if (generation !== trayGeneration) return
  if (icon.isEmpty()) throw new Error('Windows did not provide an icon for the system tray')
  tray = new Tray(icon)
  tray.setToolTip('OmnisAgent')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示 OmnisAgent', click: showWorkbench },
    { type: 'separator' },
    { label: '退出并停止本机服务', click: () => { void lifecycle?.explicitExit() } },
  ]))
  tray.on('click', showWorkbench)
  tray.on('double-click', showWorkbench)
}

function setNotificationFeedEnabled(enabled: boolean): void {
  if (!enabled) { eventFeed?.abort(); eventFeed = undefined; return }
  if (eventFeed || !daemon || !lifecycle) return
  const connection = daemon, controller = new AbortController()
  eventFeed = controller
  void watchScheduleEvents({ url: connection.url, cookie: `${connection.cookie.name}=${connection.cookie.value}`, signal: controller.signal,
    onEvent: event => lifecycle?.notifyEvent(event),
  }).finally(() => { if (eventFeed === controller) eventFeed = undefined })
}

function makeDesktopLifecycle(userData: string): DesktopLifecycle {
  const effects: DesktopLifecycleEffects = {
    setLaunchAtLogin: enabled => { if (process.platform === 'win32') app.setLoginItemSettings({ openAtLogin: enabled }) },
    setTrayEnabled,
    setNotifications: setNotificationFeedEnabled,
    hideWindow: () => { if (window && !window.isDestroyed()) window.hide() },
    showWindow: showWorkbench,
    notify: (title, body) => { if (Notification.isSupported()) new Notification({ title, body, silent: true }).show() },
    quit: () => app.quit(),
  }
  return new DesktopLifecycle(preferencesStore(userData), effects)
}

function registerIpc(): void {
  const handle = (channel: string, callback: (...arguments_: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...arguments_) => { trusted(event); return callback(...arguments_) })
  }
  handle('omnis:desktop:preferences:get', () => lifecycle!.getPreferences())
  handle('omnis:desktop:preferences:update', value => lifecycle!.update(parseDesktopPreferenceUpdate(value)))
  handle('omnis:desktop:exit', () => lifecycle!.explicitExit())
  handle('omnis:browser:navigate', (url, bounds) => preview!.navigate(url, bounds))
  handle('omnis:browser:hide', () => preview!.hide())
  handle('omnis:browser:back', () => preview!.back())
  handle('omnis:browser:reload', () => preview!.reload())
  handle('omnis:browser:screenshot', () => preview!.screenshot())
  handle('omnis:browser:inspect', () => preview!.inspect())
  handle('omnis:browser:controls', () => preview!.browserControls())
  handle('omnis:browser:click', control => preview!.browserClick(control))
  handle('omnis:browser:type', (control, text) => preview!.browserType(control, text))
  handle('omnis:browser:scroll', direction => preview!.browserScroll(direction))
  handle('omnis:desktop:windows', async () => desktopWindowRegistry.publish(await desktopAutomation.windows()))
  handle('omnis:desktop:controls', target => desktopAutomation.controls(desktopWindowRegistry.resolve(target)))
  handle('omnis:desktop:click', (target, control) => desktopAutomation.click(desktopWindowRegistry.resolve(target), control))
  handle('omnis:desktop:type', (target, control, text) => desktopAutomation.type(desktopWindowRegistry.resolve(target), control, text))
  handle('omnis:desktop:handoff', (target, control, title, text) => desktopAutomation.handoff(desktopWindowRegistry.resolve(target), control, title, text))
  handle('omnis:desktop:scroll', (target, control, direction) => desktopAutomation.scroll(desktopWindowRegistry.resolve(target), control, direction))
  handle('omnis:document:pdf', async (title, content) => {
    if (!window || typeof title !== 'string' || typeof content !== 'string' || !content.trim() ||
      title.length > 200 || Buffer.byteLength(content) > 512 * 1024) throw new Error('文稿为空或超出 PDF 导出限制。')
    const choice = await dialog.showSaveDialog(window, { title: '保存 PDF', defaultPath: (title.replace(/[\\/:*?"<>|]/g, '_') || '文稿') + '.pdf',
      filters: [{ name: 'PDF', extensions: ['pdf'] }] })
    if (choice.canceled || !choice.filePath) return false
    if (!choice.filePath.toLowerCase().endsWith('.pdf')) throw new Error('请选择 .pdf 后缀的文件。')
    const paper = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false, nodeIntegration: false, contextIsolation: true } })
    const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    try {
      const markup = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'"><style>body{font:12pt/1.75 "Microsoft YaHei",sans-serif;overflow-wrap:anywhere}article{white-space:pre-wrap}h1{font-size:19pt}</style><h1>${escape(title)}</h1><article>${escape(content)}</article>`
      await paper.loadURL('data:text/html;charset=utf-8;base64,' + Buffer.from(markup).toString('base64'))
      const pdf = await paper.webContents.printToPDF({ pageSize: 'A4' })
      await writeFile(choice.filePath, pdf)
      return true
    } finally { paper.destroy() }
  })
  handle('omnis:open-external', url => shell.openExternal(previewUrl(url)))
  handle('omnis:pick-directory', async () => {
    if (!window || window.isDestroyed()) return null
    const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'], title: '选择项目目录' })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  handle('omnis:connection-info', () => {
    const connection = daemon!
    const port = new URL(connection.url).port
    const portSuffix = port ? `:${port}` : ''
    const addresses = Object.values(networkInterfaces()).flat().filter(address => address?.family === 'IPv4' && !address.internal)
    const lanUrls = connection.host === '0.0.0.0' || connection.host === '::'
      ? addresses.map(address => `http://${address!.address}${portSuffix}`)
      : addresses.filter(address => address!.address === connection.host).map(address => `http://${address!.address}${portSuffix}`)
    return { url: connection.url, token: connection.token, lanUrls: [...new Set(lanUrls)] }
  })
}

async function createWorkbench(): Promise<void> {
  const connection = daemon!
  const workbenchSession = session.fromPartition('omnis-workbench', { cache: false })
  workbenchSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  workbenchSession.setPermissionCheckHandler(() => false)
  await workbenchSession.cookies.set(connection.cookie)
  window = new BrowserWindow({
    title: 'OmnisAgent', width: 1440, height: 940, minWidth: 880, minHeight: 600, show: false,
    backgroundColor: '#ffffff', autoHideMenuBar: true,
    webPreferences: {
      session: workbenchSession, preload: join(directory, 'preload.cjs'), contextIsolation: true, sandbox: true,
      nodeIntegration: false, nodeIntegrationInSubFrames: false, webSecurity: true,
      allowRunningInsecureContent: false, webviewTag: false, spellcheck: false, safeDialogs: true,
    },
  })
  preview = new PreviewController(window)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => { if (!workbenchNavigationAllowed(event.url, connection.url)) event.preventDefault() })
  window.webContents.on('will-redirect', event => { if (!workbenchNavigationAllowed(event.url, connection.url)) event.preventDefault() })
  window.webContents.on('will-frame-navigate', event => {
    if (!event.isMainFrame || !workbenchNavigationAllowed(event.url, connection.url)) event.preventDefault()
  })
  window.webContents.on('will-attach-webview', event => event.preventDefault())
  window.webContents.on('render-process-gone', (_event, details) => {
    if (!quitting) { dialog.showErrorBox('OmnisAgent 工作台已停止', `渲染进程异常退出（${details.reason}）。应用将安全关闭，请重新打开。`); app.quit() }
  })
  window.on('close', event => {
    if (!quitting && tray && !tray.isDestroyed() && lifecycle?.closeWindow() === 'hidden') event.preventDefault()
  })
  window.on('resize', () => preview?.resize())
  window.on('closed', () => { preview?.hide(); window = undefined })
  registerIpc()
  const currentWindow = window
  await currentWindow.loadURL(`${connection.url}/`)
  if (!currentWindow.isDestroyed()) currentWindow.show()
}

async function shutdown(): Promise<void> {
  if (quitting) return
  quitting = true
  preview?.hide()
  eventFeed?.abort(); eventFeed = undefined
  setTrayEnabled(false)
  try { await daemon?.stop() }
  catch (error) { dialog.showErrorBox('OmnisAgent 退出异常', errorText(error)) }
  quitReady = true
  app.quit()
}

app.on('before-quit', event => { if (!quitReady) { event.preventDefault(); void shutdown() } })
app.on('window-all-closed', () => { if (!lifecycle?.getPreferences().closeToTray || !tray || tray.isDestroyed()) app.quit() })

if (!app.requestSingleInstanceLock()) {
  quitReady = true
  app.quit()
} else {
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus() } })
  void (async () => {
    try {
      const config = daemonConfig()
      app.setPath('userData', join(config.dataDir, 'desktop'))
      await app.whenReady()
      Menu.setApplicationMenu(null)
      daemon = await connectOrStartDaemon({ executable: process.execPath, entrypoint: join(directory, '..', 'server', 'main.js'), config,
        onUnexpectedExit: message => { if (!quitting) { dialog.showErrorBox('OmnisAgent 后台服务已停止', message); app.quit() } },
      })
      if (quitting) { await daemon.stop(); return }
      lifecycle = makeDesktopLifecycle(app.getPath('userData'))
      await lifecycle.initialize()
      await createWorkbench()
    } catch (error) {
      if (!quitting) dialog.showErrorBox('OmnisAgent 启动失败', errorText(error))
      await shutdown()
    }
  })()
}
