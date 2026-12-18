import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopBridge } from '../shared/types.js'

// Keep the sandbox preload self-contained: Electron supplies this sole runtime import.
const bridge: DesktopBridge = {
  desktopPreferences: () => ipcRenderer.invoke('omnis:desktop:preferences:get'),
  updateDesktopPreferences: value => ipcRenderer.invoke('omnis:desktop:preferences:update', value),
  exitDesktop: () => ipcRenderer.invoke('omnis:desktop:exit'),
  saveDocumentPdf: (title, content) => ipcRenderer.invoke('omnis:document:pdf', title, content),
  browserNavigate: (url, bounds) => ipcRenderer.invoke('omnis:browser:navigate', url, bounds),
  browserHide: () => ipcRenderer.invoke('omnis:browser:hide'),
  browserBack: () => ipcRenderer.invoke('omnis:browser:back'),
  browserReload: () => ipcRenderer.invoke('omnis:browser:reload'),
  browserScreenshot: () => ipcRenderer.invoke('omnis:browser:screenshot'),
  browserInspect: () => ipcRenderer.invoke('omnis:browser:inspect'),
  browserControls: () => ipcRenderer.invoke('omnis:browser:controls'),
  browserClick: control => ipcRenderer.invoke('omnis:browser:click', control),
  browserType: (control, text) => ipcRenderer.invoke('omnis:browser:type', control, text),
  browserScroll: direction => ipcRenderer.invoke('omnis:browser:scroll', direction),
  desktopWindows: () => ipcRenderer.invoke('omnis:desktop:windows'),
  desktopControls: target => ipcRenderer.invoke('omnis:desktop:controls', target),
  desktopClick: (target, control) => ipcRenderer.invoke('omnis:desktop:click', target, control),
  desktopType: (target, control, text) => ipcRenderer.invoke('omnis:desktop:type', target, control, text),
  desktopHandoff: (target, control, title, text) => ipcRenderer.invoke('omnis:desktop:handoff', target, control, title, text),
  desktopScroll: (target, control, direction) => ipcRenderer.invoke('omnis:desktop:scroll', target, control, direction),
  connectionInfo: () => ipcRenderer.invoke('omnis:connection-info'),
  openExternal: url => ipcRenderer.invoke('omnis:open-external', url),
  pickDirectory: () => ipcRenderer.invoke('omnis:pick-directory'),
}

if (process.isMainFrame) contextBridge.exposeInMainWorld('omnis', Object.freeze(bridge))
