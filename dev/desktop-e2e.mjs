// Desktop shell smoke test (desktop/, Electron) against the dev stack: npm run server:up, npm run dev, then
// npm run e2e:desktop. ORBITS_ELECTRON=<path to an executable> tests a packaged build (e.g. an extracted AppImage).
// Resets the dev database. The window stays hidden (ORBITS_DESKTOP_TEST=1).
import { _electron as electron } from 'playwright-core'
import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }

const APP = process.env.APP ?? 'http://localhost:5173'
const API = process.env.API ?? 'http://localhost:28080'
const desktopDir = fileURLToPath(new URL('../desktop', import.meta.url))
const compose = cmd => execSync(`docker compose --env-file .env.orbits -f compose.yaml ${cmd}`, { cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: 'ignore' })
const json = async (method, path, token, body) => {
  const r = await fetch(API + path, { method, headers: { 'content-type': 'application/json', accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const t = await r.text()
  if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${t}`)
  return t ? JSON.parse(t) : {}
}

compose('--profile web down -v')
compose('up -d')
for (let i = 0; i < 60; i++) { try { if ((await fetch(API + '/health')).ok) break } catch {} await new Promise(r => setTimeout(r, 1000)) }

// two people, a workspace
const alice = await json('POST', '/v1/auth/signup', null, { handle: 'alice', displayName: '앨리스', email: 'a@ex.com', password: 'password123', locale: 'ko' })
const ws = await json('POST', '/v1/workspaces', alice.token, { name: 'Desk' })
const invite = await json('POST', `/v1/workspaces/${ws.id}/invites`, alice.token, {})
const bob = await json('POST', '/v1/auth/signup', null, { handle: 'bob', displayName: '밥', email: 'b@ex.com', password: 'password123', inviteCode: invite.code, locale: 'ko' })

const userData = mkdtempSync(join(tmpdir(), 'orbits-desktop-'))
const launch = () => electron.launch({
  executablePath: process.env.ORBITS_ELECTRON ?? createRequire(new URL('../desktop/package.json', import.meta.url))('electron'),
  args: [...(process.env.ORBITS_ELECTRON ? [] : [desktopDir]), '--no-sandbox'],
  env: { ...process.env, ORBITS_DESKTOP_TEST: '1', ORBITS_DESKTOP_USER_DATA: userData, LANG: 'ko_KR.UTF-8' },
})

let app = await launch()
let win = await app.firstWindow()
win.on('pageerror', e => console.log('pageerror', e.message))
const flavor = process.env.ORBITS_FLAVOR ?? 'prod' // the flavor of ORBITS_ELECTRON's build
if (process.env.ORBITS_EXPECT_FIXED_SERVER === '1') {
  await win.getByRole('button', { name: '로그인' }).waitFor({ timeout: 20000 })
  assert.equal(new URL(win.url()).origin, new URL(APP).origin)
  assert.ok(await win.evaluate(async () => (await window.spaceDesktop.setServer('https://another.example')).error))
  await win.evaluate(() => window.spaceDesktop.changeServer())
  assert.equal(await win.evaluate(() => window.spaceDesktop.getServer()), new URL(APP).origin)
  console.log('✓ fixed build: opens the embedded server and rejects changes')
} else {
  const expectedName = process.env.ORBITS_ELECTRON
    ? { prod: 'Orbits Self-hosted', stg: 'Orbits STG Self-hosted', dev: 'Orbits DEV Self-hosted' }[flavor]
    : 'orbits' // npm start uses the unpackaged desktop/package.json
  assert.equal(await app.evaluate(({ app }) => app.getName()), expectedName)
  assert.ok((await win.locator('#logo').getAttribute('src')).includes(`icons/${flavor}/`), 'the flavor\'s icon on the first-run screen')
  await win.waitForFunction(() => document.querySelector('#logo').naturalWidth > 0)
  await win.locator('#url').fill(APP)
  await win.locator('#go').click()
  await win.getByRole('button', { name: '로그인' }).waitFor({ timeout: 20000 })
  assert.equal(new URL(win.url()).origin, new URL(APP).origin)
  console.log(`✓ first run (${flavor}): its name and icon, choose the server, the app loads from it`)
}

await win.getByLabel('핸들').fill('alice')
await win.getByLabel('비밀번호').fill('password123')
await win.getByRole('button', { name: '로그인' }).click()
await win.getByText('참여한 채널이 없습니다').waitFor()
const me = await json('GET', '/v1/devices', (await win.evaluate(() => localStorage.getItem('token'))))
const deviceName = `orbits Desktop on ${process.platform === 'darwin' ? 'macOS' : 'Linux'}`
assert.ok(me.devices.find(d => d.current).name.startsWith(deviceName), 'device named by the shell')
console.log('✓ sign-in inside the shell; the device is named', deviceName)

// no push service in Electron: the app notifies from its WebSocket while the window is in the background
await win.getByRole('button', { name: '설정', exact: true }).click()
await win.getByRole('tab', { name: '알림', exact: true }).click()
const desktopAlerts = win.getByRole('checkbox', { name: '이 기기에서 데스크톱 알림 받기' })
assert.ok(await desktopAlerts.isChecked())
assert.equal(await win.getByText(/이 브라우저는 푸시 알림/).count(), 0)
await desktopAlerts.uncheck()
assert.ok(!await desktopAlerts.isChecked())
await desktopAlerts.check()
const dm = (await json('POST', '/v1/rpc', bob.token, { reqId: '1', createConversation: { kind: 'DM', memberIds: [alice.user.id], workspaceId: ws.id } })).conversations.conversations[0]
await json('POST', '/v1/rpc', bob.token, { reqId: '2', send: { conversationId: dm.id, clientMsgId: '11', plain: { message: { content: { text: '데스크톱 알림 테스트 https://example.com/link' } } } } })
await win.locator('.side .ch', { hasText: '밥' }).waitFor()
// The notification is immediate; the launcher badge follows the debounced server count via IPC.
const badgeDeadline = Date.now() + 10_000
let badge = await app.evaluate(() => global.spaceDesktopTest.badge)
while (badge !== 1 && Date.now() < badgeDeadline) {
  await delay(100)
  badge = await app.evaluate(() => global.spaceDesktopTest.badge)
}
assert.equal(badge, 1)
if (process.platform === 'darwin') assert.equal(await app.evaluate(({ app }) => app.dock.getBadge()), '1')
console.log('✓ a DM in the background: desktop notification and launcher badge')

assert.deepEqual(await app.evaluate(() => {
  const note = global.spaceDesktopTest.notification
  note.click()
  return [note.title, note.body, note.tag]
}), ['밥', '데스크톱 알림 테스트 https://example.com/link', `c:${dm.id}`])
await win.locator('.top b', { hasText: '밥' }).waitFor()
assert.ok(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()))
const readDeadline = Date.now() + 10_000
while (await app.evaluate(() => global.spaceDesktopTest.badge) && Date.now() < readDeadline) await delay(100)
assert.equal(await app.evaluate(() => global.spaceDesktopTest.badge), 0)
if (process.platform === 'darwin') assert.equal(await app.evaluate(({ app }) => app.dock.getBadge()), '')
console.log('✓ native notification click restores the running window, opens the DM and clears the badge')

const [major, minor, patch] = pkg.version.split('.').map(Number)
const next = `${major}.${minor}.${patch + 1}`
await win.route('**/v1/pwa/version', route => route.fulfill({ json: { version: next, notes: 'Web release' } }))
await win.evaluate(() => window.dispatchEvent(new Event('online')))
const banner = win.locator('.side .pwa-update')
await banner.getByText(`새 버전 ${next}을 사용할 수 있어요.`).waitFor({ timeout: 10000 })
await banner.getByText('Web release').waitFor()
assert.ok((await banner.boundingBox()).y > (await win.locator('.side .nav').boundingBox()).y, 'below the conversation list')
await banner.getByRole('button', { name: '나중에' }).click()
await banner.waitFor({ state: 'hidden' })
console.log('✓ desktop offers a web update without leaving the open DM')
await app.evaluate(({ net }) => {
  const fetch = net.fetch
  net.fetch = (url, options) => String(url).startsWith('https://github.com/orbits-chat/orbits-pwa/releases/download/desktop-latest/VERSION-')
    ? Promise.resolve(new Response('1.2.3\n')) : fetch(url, options)
})
await win.getByRole('button', { name: '설정', exact: true }).click()
await win.getByRole('tab', { name: '버전', exact: true }).click()
const versions = win.locator('.version-panel dd')
await versions.nth(3).getByText(flavor === 'prod' && process.env.ORBITS_EXPECT_FIXED_SERVER !== '1' ? '1.2.3' : '확인할 수 없음').waitFor({ timeout: 12000 })
assert.deepEqual((await versions.allTextContents()).slice(0, 3), [pkg.version, next, await app.evaluate(({ app }) => app.getVersion())])
await win.getByRole('button', { name: '새로고침하여 업데이트' }).waitFor()
await win.unroute('**/v1/pwa/version')
await win.route('**/v1/pwa/version', route => route.fulfill({ status: 204 }))
await win.getByRole('button', { name: '다시 확인' }).click()
await versions.nth(1).getByText('확인할 수 없음').waitFor()
assert.equal(await win.locator('.version-panel .send').count(), 0)
await win.locator('.side .ch', { hasText: '밥' }).click()
console.log('✓ version tab separates desktop and web releases, rechecks after dismissal and handles no announcement')
await win.locator('.body a', { hasText: 'https://example.com/link' }).click()
await win.evaluate(() => { location.href = 'https://evil.example/phish' })
await new Promise(r => setTimeout(r, 500))
assert.deepEqual(await app.evaluate(() => global.spaceDesktopTest.opened), ['https://example.com/link', 'https://evil.example/phish'])
assert.equal(new URL(win.url()).origin, new URL(APP).origin, 'the window stays on the server')
console.log('✓ links open in the system browser; the window never leaves the server')

if (!process.env.ORBITS_ELECTRON) {
  const token = await win.evaluate(async () => {
    const bridge = window.spaceDesktop
    const token = await bridge.saveDownload(new TextEncoder().encode('saved attachment'), '../example.txt')
    await bridge.openDownload(token, true)
    await bridge.openDownload(token, false)
    return token
  })
  assert.deepEqual(await app.evaluate(() => global.spaceDesktopTest.downloadActions), [{ token, inFolder: true }, { token, inFolder: false }])
  await assert.rejects(win.evaluate(() => window.spaceDesktop.openDownload('/etc/hosts', false)), /Unknown download/)
  console.log('✓ native download reveal/open requires a token for a saved file, not an arbitrary path')
}

await app.close()
app = await launch()
win = await app.firstWindow()
await win.locator('.side .ch', { hasText: '밥' }).waitFor({ timeout: 20000 })
await app.close()
console.log('✓ restart: straight into the signed-in app')
