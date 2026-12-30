// orbits desktop: the orbits PWA from the user's server in its own window (GUIDE 6). The page runs on the server's
// origin (the server sends no CORS headers), so this shell only adds what a browser tab lacks: a window that stays
// connected in the tray, the launcher badge, links in the system browser, and a first-run server choice.
'use strict'
const { app, BrowserWindow, dialog, Menu, Notification, Tray, ipcMain, nativeImage, net, session, shell } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

// Tests: a hidden window, no tray, nothing opened outside, an isolated profile.
const TEST = process.env.ORBITS_DESKTOP_TEST === '1'
const MAC = process.platform === 'darwin'
// the flavor this build is (desktop/build.mjs writes it into the packaged package.json; `npm start` runs prod)
const META = require('./package.json')
const FLAVOR = META.flavor || 'prod'
const FIXED_SERVER = META.fixedServer || ''
const icon = name => path.join(__dirname, 'icons', FLAVOR, name)
// Display names can change without moving existing sessions/settings into a new profile.
const userData = process.env.ORBITS_DESKTOP_USER_DATA || (META.profileName ? path.join(app.getPath('appData'), META.profileName) : '')
if (userData) {
  fs.mkdirSync(userData, { recursive: true })
  app.setPath('userData', userData)
}

const STRINGS = {
  en: { open: 'Open orbits', server: 'Change server…', quit: 'Quit' },
  ko: { open: 'orbits 열기', server: '서버 변경…', quit: '종료' },
  ja: { open: 'orbits を開く', server: 'サーバーを変更…', quit: '終了' },
  de: { open: 'orbits öffnen', server: 'Server wechseln…', quit: 'Beenden' },
}
const s = () => STRINGS[app.getLocale().split('-')[0]] ?? STRINGS.en

const configFile = () => path.join(app.getPath('userData'), 'config.json')
function readConfig() {
  try { return JSON.parse(fs.readFileSync(configFile(), 'utf8')) } catch { return {} }
}
function writeConfig(c) {
  fs.mkdirSync(path.dirname(configFile()), { recursive: true })
  fs.writeFileSync(configFile(), JSON.stringify(c, null, 2))
}

let win
let tray
let quitting = false
const opened = [] // TEST: what would have gone to the system browser
const test = { opened, badge: 0, downloadActions: [] }
const savedDownloads = new Map()

const serverOrigin = () => { try { return FIXED_SERVER || new URL(readConfig().server).origin } catch { return null } }

/** http(s) and mailto only, to the system browser (CG 16). */
function openExternal(url) {
  try {
    const u = new URL(url)
    if (!['http:', 'https:', 'mailto:'].includes(u.protocol)) return
    if (TEST) opened.push(u.href)
    else void shell.openExternal(u.href)
  } catch { /* not a URL */ }
}

/** A server address the user typed: https, or http only for this machine and private networks. */
function normalize(input) {
  const u = new URL(/^[a-z]+:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`)
  const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/.test(u.hostname)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('https:// is required (http only for local addresses)')
  return u.origin
}

const setupPage = previous => win.loadFile(path.join(__dirname, 'setup.html'), { query: { flavor: FLAVOR, previous: previous || META.defaultServer || '' } })

function loadServer() {
  const origin = serverOrigin()
  if (!origin) return setupPage()
  return win.loadURL(`${origin}/`)
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 360, minHeight: 480,
    show: false, title: app.getName(), autoHideMenuBar: true, backgroundColor: '#0d1117',
    icon: icon('icon-1024.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: true },
  })
  if (!TEST) win.once('ready-to-show', () => win.show())
  // pages of the server stay inside; anything else opens in the system browser
  win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' } })
  win.webContents.on('will-navigate', (e, url) => {
    const origin = serverOrigin()
    if ((!FIXED_SERVER && url.startsWith('file:')) || (origin && new URL(url).origin === origin)) return
    e.preventDefault()
    openExternal(url)
  })
  if (FIXED_SERVER) win.webContents.on('will-redirect', (e, url) => {
    if (new URL(url).origin !== FIXED_SERVER) e.preventDefault()
  })
  // the window closes to the tray, so the WebSocket stays and notifications keep coming
  win.on('close', e => { if (!quitting && tray) { e.preventDefault(); win.hide() } })
  void loadServer()
}

function showWindow() {
  if (!win) return
  if (win.isMinimized()) win.restore()
  if (MAC) app.show()
  win.show()
  win.focus()
  win.webContents.focus()
}

function changeServer() {
  if (FIXED_SERVER) return
  const c = readConfig()
  delete c.server
  writeConfig(c)
  void setupPage(serverOrigin())
  showWindow()
}

function createTray() {
  // macOS menu bar: a small template image (alpha only), so it follows the light/dark menu bar
  const image = nativeImage.createFromPath(MAC ? path.join(__dirname, 'icons', 'tray-template.png') : icon('icon-192.png'))
  if (MAC) { image.setTemplateImage(true) } // 36 px drawn at 18 pt
  tray = new Tray(MAC ? image.resize({ width: 18, height: 18 }) : image)
  tray.setToolTip(app.getName())
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: s().open, click: showWindow },
    ...(!FIXED_SERVER ? [{ label: s().server, click: changeServer }] : []),
    { type: 'separator' },
    { label: s().quit, click: () => { quitting = true; app.quit() } },
  ]))
  tray.on('click', showWindow)
}

// ---- what the page may ask for (preload.js)

ipcMain.handle('server:set', async (_e, input) => {
  if (FIXED_SERVER) return { error: 'The server is fixed in this build.' }
  let origin
  try { origin = normalize(String(input)) } catch (err) { return { error: err.message } }
  try {
    const res = await net.fetch(`${origin}/health`, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return { error: `${origin}/health answered ${res.status}` }
  } catch (err) {
    return { error: `${origin} cannot be reached (${err.message})` }
  }
  writeConfig({ ...readConfig(), server: origin })
  void loadServer()
  return { ok: true }
})
ipcMain.handle('server:get', () => serverOrigin())
ipcMain.on('server:change', changeServer)
ipcMain.on('badge', (_e, n) => {
  const count = Number.isSafeInteger(n) && n > 0 ? n : 0
  test.badge = count
  if (MAC) app.dock.setBadge(count ? String(count) : '')
  else app.setBadgeCount(count)
})
ipcMain.on('focus', showWindow)
ipcMain.on('open-external', (_e, url) => openExternal(String(url)))

function appOrigin(event) {
  const frame = event.senderFrame
  if (event.sender !== win?.webContents || !frame || frame !== event.sender.mainFrame) throw new Error('Not the app window')
  const origin = new URL(frame.url).origin
  if (origin !== serverOrigin()) throw new Error('Not the configured server')
  return origin
}

ipcMain.handle('version:get', async event => {
  appOrigin(event)
  const current = app.getVersion()
  const os = MAC ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'
  if (FLAVOR === 'prod' && META.edition !== 'custom') {
    try {
      const res = await net.fetch(`https://github.com/orbits-chat/orbits-pwa/releases/download/desktop-latest/VERSION-${os}`, {
        credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(8000),
      })
      if (res.ok) return { current, latest: (await res.text()).trim() }
    } catch { /* The installed version is still useful offline. */ }
  }
  return { current, latest: null }
})

// The main process can bring a hidden window forward before dispatching its click.
const notifications = new Map()
ipcMain.handle('notification:show', (event, title, body, tag) => {
  const origin = appOrigin(event)
  if (typeof title !== 'string' || typeof body !== 'string' || typeof tag !== 'string' || !/^c:\d+$/.test(tag)) throw new Error('Invalid notification')
  if (!TEST && !Notification.isSupported()) throw new Error('Native notifications unavailable')
  notifications.get(tag)?.close()
  return new Promise((resolve, reject) => {
    const note = new Notification({ title: title.slice(0, 256), body: body.slice(0, 200), icon: icon('icon-192.png') })
    notifications.set(tag, note)
    function finish(clicked) {
      if (notifications.get(tag) === note) notifications.delete(tag)
      resolve(clicked)
    }
    note.once('click', () => {
      if (notifications.get(tag) !== note || origin !== serverOrigin() || win.isDestroyed()) return finish(false)
      showWindow()
      finish(true)
    })
    note.once('close', () => finish(false))
    note.once('failed', () => { reject(new Error('Notification failed')); finish(false) })
    if (TEST) test.notification = { title, body, tag, click: () => note.emit('click') }
    else note.show()
  })
})

ipcMain.handle('download:save', async (event, bytes, name) => {
  const origin = appOrigin(event)
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > 128 * 1024 * 1024 || typeof name !== 'string') throw new Error('Invalid download')
  const leaf = name.replace(/[\\/\\\\:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 180)
  const safeName = !leaf || leaf === '.' || leaf === '..' ? 'download' : leaf
  const token = randomUUID()
  const result = TEST ? { filePath: path.join(app.getPath('userData'), `${token}-${safeName}`) }
    : await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('downloads'), safeName) })
  if (result.canceled || !result.filePath) return null
  // Write beside the destination so a failed write never truncates an existing file.
  const temp = path.join(path.dirname(result.filePath), `.orbits-${token}.download`)
  try {
    await fs.promises.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 })
    await fs.promises.rename(temp, result.filePath)
  } finally { await fs.promises.rm(temp, { force: true }) }
  savedDownloads.set(token, { path: result.filePath, origin })
  if (savedDownloads.size > 24) savedDownloads.delete(savedDownloads.keys().next().value)
  return token
})

ipcMain.handle('download:open', async (event, token, inFolder) => {
  const origin = appOrigin(event)
  const saved = savedDownloads.get(token)
  if (!saved || saved.origin !== origin) throw new Error('Unknown download')
  if (TEST) { test.downloadActions.push({ token, inFolder: !!inFolder }); return }
  if (inFolder) shell.showItemInFolder(saved.path)
  else {
    const answer = await dialog.showMessageBox(win, {
      type: 'question', message: path.basename(saved.path), buttons: ['Open', 'Cancel'], defaultId: 1, cancelId: 1,
    })
    if (answer.response !== 0) return
    const error = await shell.openPath(saved.path)
    if (error) throw new Error(error)
  }
})

// ---- start

if (META.requireSandbox && app.commandLine.hasSwitch('no-sandbox')) {
  const message = 'This Orbits AppImage requires Chromium sandbox support. Use the .deb package if your system blocks unprivileged user namespaces.'
  console.error(message)
  if (!TEST) dialog.showErrorBox('Orbits cannot start safely', message)
  app.exit(1)
} else if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', showWindow)
  app.whenReady().then(() => {
    // only what the app uses; Electron would grant everything otherwise
    const allowed = new Set(['notifications', 'clipboard-sanitized-write', 'fullscreen'])
    session.defaultSession.setPermissionRequestHandler((wc, permission, done) => done(allowed.has(permission)))
    session.defaultSession.setPermissionCheckHandler((wc, permission) => allowed.has(permission))
    // macOS: copy, paste and undo work through the Edit menu, and Cmd+Q / Cmd+W through the app and window menus
    Menu.setApplicationMenu(MAC ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]) : null)
    createWindow()
    if (!TEST) createTray()
  })
  app.on('before-quit', () => { quitting = true })
  app.on('activate', showWindow) // macOS: clicking the Dock icon brings the hidden window back
  app.on('window-all-closed', () => { if (!tray) app.quit() })
}

// for tests (Playwright evaluates in the main process)
global.spaceDesktopTest = test
