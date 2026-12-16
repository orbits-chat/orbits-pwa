// The only bridge between the page and the desktop shell (contextIsolation and sandbox on). The web app sees it as
// window.spaceDesktop and switches to src/platform/desktop.ts.
'use strict'
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('spaceDesktop', {
  os: process.platform,
  setBadge: n => ipcRenderer.send('badge', n),
  focus: () => ipcRenderer.send('focus'),
  openExternal: url => ipcRenderer.send('open-external', url),
  getServer: () => ipcRenderer.invoke('server:get'),
  setServer: url => ipcRenderer.invoke('server:set', url),
  changeServer: () => ipcRenderer.send('server:change'),
})
