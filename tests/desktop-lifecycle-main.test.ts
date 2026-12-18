import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const settle = async (condition: () => boolean) => {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(condition(), 'isolated desktop main did not settle')
}

async function desktop(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-main-lifecycle-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const electronPath = join(directory, 'electron.mjs'), daemonPath = join(directory, 'daemon.mjs'), previewPath = join(directory, 'preview.mjs')
  await writeFile(electronPath, `
import { EventEmitter } from 'node:events';
export const effects = { login: [], notifications: [], errors: [], trays: [], quit: false };
class FakeApp extends EventEmitter {
  paths = new Map();
  setPath(name, path) { this.paths.set(name, path); }
  getPath(name) { return this.paths.get(name); }
  requestSingleInstanceLock() { return true; }
  whenReady() { return Promise.resolve(); }
  getFileIcon() { return Promise.resolve({ fixture: true, isEmpty() { return false; } }); }
  setLoginItemSettings(value) { effects.login.push(value); }
  quit() { const event = { prevented: false, preventDefault() { this.prevented = true; } }; this.emit('before-quit', event); if (!event.prevented) effects.quit = true; }
}
export const app = new FakeApp();
export class BrowserWindow extends EventEmitter {
  static instances = [];
  hidden = false; destroyed = false;
  webContents = Object.assign(new EventEmitter(), { id: 51, mainFrame: { fixture: 'frame' }, setWindowOpenHandler() {} });
  constructor() { super(); BrowserWindow.instances.push(this); }
  loadURL() { return Promise.resolve(); }
  isDestroyed() { return this.destroyed; }
  isMinimized() { return false; }
  hide() { this.hidden = true; }
  show() { this.hidden = false; }
  focus() {}
  restore() {}
  close() { const event = { prevented: false, preventDefault() { this.prevented = true; } }; this.emit('close', event); if (!event.prevented) { this.destroyed = true; this.emit('closed'); app.emit('window-all-closed'); } }
}
export class Tray extends EventEmitter {
  destroyed = false; menu;
  constructor() { super(); effects.trays.push(this); }
  setToolTip() {}
  setContextMenu(value) { this.menu = value; }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; }
}
export class Notification { static isSupported() { return true; } constructor(value) { this.value = value; } show() { effects.notifications.push(this.value); } }
export const dialog = { showErrorBox(...value) { effects.errors.push(value); } };
export const handlers = new Map();
export const ipcMain = { handle(channel, operation) { handlers.set(channel, operation); } };
export const Menu = { setApplicationMenu() {}, buildFromTemplate(value) { return value; } };
export const session = { fromPartition() { return { cookies: { set: async () => {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }; } };
export const shell = { openExternal: async () => {} };
`)
  await writeFile(daemonPath, `
export const effects = { stop: 0 };
export const daemonConfig = () => ({ dataDir: ${JSON.stringify(directory)}, host: '127.0.0.1', port: 4318, url: 'http://127.0.0.1:4318' });
export const connectOrStartDaemon = async () => ({ url: 'http://127.0.0.1:4318', host: '127.0.0.1', owned: true, cookie: { name: 'omnis_session', value: 'fixture' }, stop: async () => { effects.stop++; } });
`)
  await writeFile(previewPath, 'export class PreviewController { hide() {} resize() {} }')
  const filename = fileURLToPath(new URL('../src/desktop/main.ts', import.meta.url))
  const parsed = ts.createSourceFile('main.ts', await readFile(filename, 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
  const transformed = ts.transform(parsed, [context => root => ts.visitNode(root, function visit(item): ts.VisitResult<ts.Node> {
    if (ts.isImportDeclaration(item) && ts.isStringLiteral(item.moduleSpecifier)) {
      if (item.importClause?.isTypeOnly) return undefined
      const specifier = item.moduleSpecifier.text
      const target = specifier === 'electron' ? electronPath : specifier === './daemon.js' ? daemonPath : specifier === './preview.js' ? previewPath : specifier.startsWith('.') ? resolve(dirname(filename), specifier.replace(/\.js$/, '.ts')) : null
      return target ? ts.factory.updateImportDeclaration(item, item.modifiers, item.importClause, ts.factory.createStringLiteral(pathToFileURL(target).href), item.attributes) : item
    }
    return ts.visitEachChild(item, visit, context)
  }) as ts.SourceFile])
  const main = join(directory, 'main.mjs')
  const source = ts.transpileModule(ts.createPrinter().printFile(transformed.transformed[0]!), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  transformed.dispose()
  await writeFile(main, source)
  const electron = await import(pathToFileURL(electronPath).href), daemon = await import(pathToFileURL(daemonPath).href)
  await import(pathToFileURL(main).href)
  await settle(() => electron.BrowserWindow.instances.length === 1 && electron.handlers.size > 0)
  const window = electron.BrowserWindow.instances[0]
  const event = { sender: { id: 51 }, senderFrame: window.webContents.mainFrame }
  event.senderFrame.url = 'http://127.0.0.1:4318/'
  const invoke = (channel: string, ...values: unknown[]) => electron.handlers.get(channel)(event, ...values)
  return { electron, daemon, window, invoke }
}

test('desktop main defaults do not register login launch and normal close stops its owned daemon', async t => {
  const { electron, daemon, window } = await desktop(t)
  assert.deepEqual(electron.effects.login, [])
  assert.deepEqual(electron.effects.trays, [])
  assert.deepEqual(electron.effects.notifications, [])
  window.close()
  await settle(() => electron.effects.quit)
  assert.equal(daemon.effects.stop, 1)
  assert.deepEqual(electron.effects.errors, [])
})

test('desktop main applies tray and login opt-ins only after trusted save, and explicit exit stops the daemon', async t => {
  const { electron, daemon, window, invoke } = await desktop(t)
  await invoke('omnis:desktop:preferences:update', { closeToTray: true, launchAtLogin: true })
  await settle(() => electron.effects.trays.length === 1)
  assert.deepEqual(electron.effects.login, process.platform === 'win32' ? [{ openAtLogin: true }] : [])
  window.close()
  assert.equal(window.hidden, true)
  assert.equal(daemon.effects.stop, 0)
  await invoke('omnis:desktop:exit')
  await settle(() => electron.effects.quit)
  assert.equal(electron.effects.trays[0].destroyed, true)
  assert.equal(daemon.effects.stop, 1)
  assert.deepEqual(electron.effects.errors, [])
})
