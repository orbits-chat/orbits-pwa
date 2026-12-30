// The only bridge between the page and the desktop shell (contextIsolation and sandbox on). The web app sees it as
// window.spaceDesktop and switches to src/platform/desktop.ts.
'use strict'
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('spaceDesktop', {
  os: process.platform,
  getVersion: () => ipcRenderer.invoke('version:get'),
  setBadge: n => ipcRenderer.send('badge', n),
  focus: () => ipcRenderer.send('focus'),
  notify: (title, body, tag) => ipcRenderer.invoke('notification:show', title, body, tag),
  openExternal: url => ipcRenderer.send('open-external', url),
  saveDownload: (bytes, name) => ipcRenderer.invoke('download:save', bytes, name),
  openDownload: (token, inFolder) => ipcRenderer.invoke('download:open', token, inFolder),
  getServer: () => ipcRenderer.invoke('server:get'),
  setServer: url => ipcRenderer.invoke('server:set', url),
  changeServer: () => ipcRenderer.send('server:change'),
})
