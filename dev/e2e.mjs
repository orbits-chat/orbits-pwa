// Smoke test against the dev stack: npm run server:up, npm run dev, then npm run e2e. Resets the dev database.
import { chromium, devices as deviceProfiles } from 'playwright-core'
import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { checkPwaUpdate } from './pwa-update-e2e.mjs'
import pkg from '../package.json' with { type: 'json' }
const compose = cmd => execSync(`docker compose --env-file .env.orbits -f compose.yaml ${cmd}`, { cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: 'ignore' })

const APP = process.env.APP ?? 'http://localhost:5173' // or the image: APP=http://localhost:28090
const API = process.env.API ?? 'http://localhost:28080'
const OBJECT_STORE = process.env.ORBITS_S3_ORIGIN ?? 'http://localhost:28333'
const run = Date.now().toString(36)
const shots = process.env.SHOTS || '/tmp'

/** Delivers a real push event to the app's service worker (as the browser's push service would). */
async function deliverPush(ctx, page, payload) {
  const cdp = await ctx.newCDPSession(page)
  const regs = []
  cdp.on('ServiceWorker.workerRegistrationUpdated', e => regs.push(...e.registrations))
  await cdp.send('ServiceWorker.enable')
  for (let i = 0; i < 25 && !regs.some(r => r.scopeURL === `${APP}/` && !r.isDeleted); i++) await new Promise(r => setTimeout(r, 200))
  const reg = regs.find(r => r.scopeURL === `${APP}/` && !r.isDeleted)
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: APP, registrationId: reg.registrationId, data: JSON.stringify(payload) })
  await cdp.detach()
}

// fresh server state: Alice must be the first account
compose('--profile web down -v') // also the image container, if a previous run started it
compose('up -d')
for (let i = 0; i < 60; i++) { try { if ((await fetch(API + '/health')).ok) break } catch {} await new Promise(r => setTimeout(r, 1000)) }

const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome', headless: true })
const errors = []
async function newUser() {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 820 }, colorScheme: 'dark', locale: 'ko-KR' })
  const page = await ctx.newPage()
  page.on('pageerror', e => errors.push(String(e)))
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  return { ctx, page }
}
const json = async (method, path, token, body) => {
  const r = await fetch(API + path, { method, headers: { 'content-type': 'application/json', accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const t = await r.text()
  if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${t}`)
  return t ? JSON.parse(t) : {}
}

await checkPwaUpdate(browser, APP)

// --- Alice starts at the landing page's destination, then creates the first account and becomes admin.
const A = await newUser()
const workspaceSignup = `${APP}/?createWorkspace=1&signup=1&lang=ko`
await A.page.goto(workspaceSignup)
await A.page.getByText('가입하고 워크스페이스를 만드세요.').waitFor()
assert.equal(await A.page.getByLabel(/초대 코드/).count(), 0)
await A.page.getByRole('button', { name: '이미 계정이 있나요? 로그인' }).click()
await A.page.getByRole('button', { name: '계정이 없나요? 가입하기' }).click()
await A.page.getByRole('heading', { name: 'orbits', exact: true }).evaluate(async el => {
  await el.querySelector('img').decode()
  await document.fonts.ready
  if (![...document.fonts].some(f => f.family === 'Manrope' && f.status === 'loaded')) throw new Error('Wordmark font missing')
})
await A.page.getByLabel('핸들').fill(`alice${run}`)
await A.page.getByLabel('표시 이름').fill('앨리스')
await A.page.getByLabel('이메일').fill(`alice${run}@ex.com`)
await A.page.getByLabel('비밀번호').fill('password123')
await A.page.getByRole('button', { name: '가입하기' }).click()
await A.page.setViewportSize({ width: 320, height: 680 })
await A.page.getByLabel('워크스페이스 이름', { exact: true }).fill('Startup Meme Lab')
assert.ok(await A.page.locator('body').evaluate(el => el.scrollWidth <= el.clientWidth), 'no horizontal scrolling in onboarding')
await A.page.getByRole('button', { name: '다음', exact: true }).click()
await A.page.locator('#channels').waitFor()
await A.page.getByRole('button', { name: '다음', exact: true }).click()
assert.ok(await A.page.getByRole('radio', { name: /^비공개/ }).isChecked())
await A.page.getByRole('button', { name: '다음', exact: true }).click()
await A.page.getByRole('button', { name: '워크스페이스 만들기', exact: true }).click()
await A.page.setViewportSize({ width: 1400, height: 820 })
await A.page.getByText('왼쪽에서 대화를 선택하세요').waitFor()
await A.page.locator('.side header .conn').waitFor({ state: 'hidden' })
await A.page.getByRole('button', { name: '첫 채널 만들기' }).click()
assert.equal(await A.page.getByPlaceholder('새 채널 이름').inputValue(), 'general')
await A.page.getByRole('button', { name: '대화 시작하기' }).click()
await A.page.locator('dialog').waitFor({ state: 'detached' })
await A.page.getByText('# general').first().waitFor()
await A.page.locator('.main .composer textarea').fill('안녕하세요 **굵게** `code` https://example.com')
await A.page.locator('.main .composer textarea').press('Enter')
await A.page.locator('.msg:not(.pending) .body strong', { hasText: '굵게' }).waitFor()
console.log('✓ alice: signup, workspace, channel, send')

// --- Alice makes an invite in the UI; Bob opens the link, signs up (code prefilled); Alice adds him to #general
const aliceToken = await A.page.evaluate(() => localStorage.getItem('token'))
await json('PUT', '/v1/admin/server-policy', aliceToken, { publicServer: true })
await A.page.reload()
const { workspaces } = await json('GET', '/v1/workspaces', aliceToken)
const ws = workspaces[0]
// a channel's "add members" only picks workspace members; invites live next to the workspace name
await A.page.locator('.members').getByRole('button', { name: '멤버 추가' }).click()
await A.page.getByText('이 워크스페이스에 있는 사람만 추가할 수 있습니다').waitFor() // nobody else yet
assert.equal(await A.page.locator('.dialog [role=tab]').count(), 0, 'no invite tabs in a channel')
await A.page.keyboard.press('Escape')
await A.page.locator('.side header').getByRole('button', { name: '사람 초대' }).click()
await A.page.locator('.dialog').getByRole('tab', { name: '초대 링크' }).click()
await A.page.getByRole('button', { name: '초대 만들기' }).click()
const inviteUrl = await A.page.locator('.invite-made .invite-link').textContent()
assert.ok(inviteUrl.startsWith(`${APP}/?invite=`), inviteUrl)
await A.page.locator('.chan-row', { hasText: '0회 사용' }).waitFor()
await A.page.keyboard.press('Escape')
await A.page.locator('.dialog').waitFor({ state: 'detached' })
const B = await newUser()
await B.page.goto(inviteUrl)
await B.page.getByText('초대를 받았습니다').waitFor()
await B.page.getByLabel('핸들').waitFor({ state: 'hidden' })
await B.page.getByLabel('표시 이름').fill('밥')
await B.page.getByLabel('이메일').fill(`bob${run}@ex.com`)
await B.page.getByLabel('비밀번호').fill('password123')
assert.ok((await B.page.getByLabel(/초대 코드/).inputValue()).length > 0, 'invite code prefilled')
await B.page.getByRole('button', { name: '가입하기' }).click()
await B.page.getByText('참여한 채널이 없습니다').waitFor()
const convs = await json('POST', '/v1/rpc', aliceToken, { reqId: '1', listConversations: {} })
const general = convs.conversations.conversations[0]
const { id: bobId, handle: bobHandle } = (await json('GET', '/v1/me', await B.page.evaluate(() => localStorage.getItem('token')))).user

// Only workspace creation uses private policy: this disposable stack has no SMTP.
await json('PUT', '/v1/admin/server-policy', aliceToken, { publicServer: false })
await A.page.goto(workspaceSignup) // already signed in: skip the signup form
await A.page.getByLabel('워크스페이스 이름', { exact: true }).fill('Orbits Directory')
await A.page.getByLabel(/워크스페이스 소개/).fill('Developer community')
await A.page.getByRole('button', { name: '다음', exact: true }).click()
const avatar = await A.page.evaluate(() => {
  const c = document.createElement('canvas'); c.width = c.height = 24
  const ctx = c.getContext('2d'); ctx.fillStyle = 'purple'; ctx.fillRect(0, 0, 24, 24)
  return c.toDataURL().split(',')[1]
})
await A.page.getByLabel(/워크스페이스 사진/).setInputFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: Buffer.from(avatar, 'base64') })
await A.page.locator('#photo-preview').waitFor()
await A.page.getByRole('button', { name: '다음', exact: true }).click()
const visibilityHelp = A.page.getByText('다른 사람에게 무엇이 보이나요?', { exact: true })
await visibilityHelp.press('Enter')
await A.page.getByText(/인터넷 전체에 공개되는 것은 아닙니다/).waitFor()
await visibilityHelp.press('Enter')
await A.page.getByText(/인터넷 전체에 공개되는 것은 아닙니다/).waitFor({ state: 'hidden' })
await A.page.getByRole('radio', { name: /^공개 — 이 서버에서만/ }).check()
const openJoin = A.page.getByLabel('로그인한 사용자가 초대 없이 참여할 수 있게 허용')
assert.equal(await openJoin.isChecked(), false, 'public listing does not enable open join')
await openJoin.check()
await A.page.getByRole('button', { name: '다음', exact: true }).click()
await A.page.getByRole('button', { name: '워크스페이스 만들기', exact: true }).click()
await A.page.locator('.ws.on').and(A.page.getByRole('button', { name: 'Orbits Directory' })).waitFor()
await json('PUT', '/v1/admin/server-policy', aliceToken, { publicServer: true })
const directoryWorkspace = (await json('GET', '/v1/workspaces', aliceToken)).workspaces.find(w => w.name === 'Orbits Directory')
await A.page.goto(`${APP}/?workspace=${directoryWorkspace.id}`)
await A.page.locator('.ws.on').and(A.page.getByRole('button', { name: 'Orbits Directory' })).waitFor()
await B.page.getByRole('button', { name: '워크스페이스 탐색' }).click()
const directory = B.page.getByRole('dialog', { name: '워크스페이스 탐색' })
await directory.getByLabel('워크스페이스 이름 또는 소개로 검색').fill('developer')
const directoryRow = directory.locator('li', { hasText: 'Orbits Directory' })
await directoryRow.locator('img').waitFor()
assert.equal(await directory.getByText('Startup Meme Lab').count(), 0)
await directoryRow.getByRole('button', { name: '참여하기', exact: true }).click()
await B.page.getByRole('button', { name: 'Orbits Directory' }).waitFor()
// ORB-54: joining offers a notification preset; DMs only becomes the workspace default
const preset = B.page.getByRole('dialog', { name: 'Orbits Directory 알림' })
await preset.getByRole('radio', { name: '멘션과 DM', checked: true }).waitFor()
await preset.getByLabel('DM만').check()
await preset.getByRole('button', { name: '저장', exact: true }).click()
await preset.waitFor({ state: 'detached' })
{
  const tok = await B.page.evaluate(() => localStorage.getItem('token'))
  const ws = (await json('GET', '/v1/workspaces', tok)).workspaces.find(w => w.name === 'Orbits Directory')
  let level
  for (let i = 0; i < 20 && level !== 'DMS_ONLY'; i++, await new Promise(r => setTimeout(r, 200))) level = (await json('GET', '/v1/notification-settings', tok)).workspaceDefaults?.[ws.id]
  assert.equal(level, 'DMS_ONLY')
}
console.log('✓ join preset: DMs only saved as the workspace default')
await A.page.locator('.side').getByRole('button', { name: '설정', exact: true }).click()
await A.page.getByRole('button', { name: '워크스페이스 편집' }).click()
const editor = A.page.getByRole('dialog', { name: '워크스페이스 설정' })
await editor.getByLabel('누가 참여할 수 있나요?').selectOption('invite')
await editor.getByRole('button', { name: '저장', exact: true }).click()
await editor.waitFor({ state: 'detached' })
assert.equal((await json('GET', '/v1/workspaces/discover?query=developer', aliceToken)).workspaces[0].openJoin ?? false, false)
await A.page.getByRole('button', { name: 'Startup Meme Lab' }).click()
await B.page.getByRole('button', { name: 'Startup Meme Lab' }).click()
console.log('✓ workspace directory: first-login browse, photo, description search, open join and admin can close it')

await A.page.locator('.side .ch', { hasText: 'general' }).click()
await A.page.locator('.members').getByRole('button', { name: '멤버 추가' }).click()
await A.page.getByLabel('멤버 찾기').fill('밥')
await A.page.locator('.dialog .picker .ch', { hasText: '밥' }).click()
await A.page.getByRole('button', { name: '추가', exact: true }).click()
// Bob sees the channel appear live (unknown conversation -> refresh) with an unread badge
await B.page.locator('.ch', { hasText: 'general' }).waitFor()
console.log('✓ invite link from the UI, signup with the code prefilled, member added from the panel, channel appears live')

await B.page.locator('.ch', { hasText: 'general' }).click()
await B.page.locator('.body', { hasText: '안녕하세요' }).waitFor()
await B.page.getByText(/앨리스 님이 .*참여|밥 님이 참여했습니다/).first().waitFor()
console.log('✓ bob: history with markdown and membership line')

// typing indicator and live delivery
await B.page.locator('.main .composer textarea').pressSequentially('반가워요', { delay: 30 })
await A.page.getByText('밥 님이 입력 중…').waitFor()
await B.page.keyboard.press('Enter')
await A.page.locator('.body', { hasText: '반가워요' }).waitFor()
await A.page.getByText('밥 님이 입력 중…').waitFor({ state: 'detached', timeout: 8000 })
console.log('✓ typing indicator and live message A<-B')

// presence: both visible in each other's member panel as online
await A.page.locator('.members .mem', { hasText: '밥' }).waitFor()
console.log('✓ member panel')

// Read receipts overlay the newest message without adding a line.
await A.page.locator('.main .composer textarea').fill('읽음 확인용')
await A.page.keyboard.press('Enter')
await B.page.locator('.body', { hasText: '읽음 확인용' }).waitFor()
await A.page.locator('.msg', { hasText: '읽음 확인용' }).locator('.read-heads [title="밥 읽음"]').waitFor()
assert.equal(await A.page.locator('.read-heads [title="밥 읽음"]').count(), 1, 'one read marker per member')
assert.ok(await A.page.locator('.msg', { hasText: '읽음 확인용' }).evaluate(row => {
  const receipt = row.querySelector('.read-heads')
  const height = row.getBoundingClientRect().height
  receipt.style.display = 'none'
  const unchanged = row.getBoundingClientRect().height === height
  receipt.style.display = ''
  return unchanged
}), 'read receipt does not add height')
console.log('✓ read receipts')

// ORB-2: a keyboard selection offers bold/italic/code; the result keeps the selection and renders for the reader
const formatInput = A.page.locator('.main .composer textarea')
await formatInput.fill('서식 hello world')
assert.equal(await A.page.locator('.main .format-bar').count(), 0, 'no format bar without a selection')
await formatInput.press('End')
for (let i = 0; i < 5; i++) await formatInput.press('Shift+ArrowLeft')
await A.page.locator('.main .format-bar').getByRole('button', { name: '굵게' }).click()
assert.equal(await formatInput.inputValue(), '서식 hello **world**')
assert.deepEqual(await formatInput.evaluate(el => [el.selectionStart, el.selectionEnd, el === document.activeElement]), [11, 16, true])
assert.ok(await A.page.locator('.main .format-bar').getByRole('button', { name: '굵게' }).isDisabled(), 'no nested bold')
await formatInput.press('Enter')
await B.page.locator('.body strong', { hasText: 'world' }).waitFor()
console.log('✓ composer formatting: selected text as bold, rendered for the reader')

// tabs share one WebSocket (GUIDE 3): a second tab rides on the first, and takes over when it closes
const X = await newUser()
await X.page.goto(APP)
await X.page.getByLabel('핸들').fill(`alice${run}`)
await X.page.getByLabel('비밀번호').fill('password123')
await X.page.getByRole('button', { name: '로그인' }).click()
await X.page.locator('.side .ch', { hasText: 'general' }).waitFor()
const sharedTab = await X.ctx.newPage()
let sharedSockets = 0
sharedTab.on('websocket', w => { if (w.url().includes('/v1/ws')) sharedSockets++ })
await sharedTab.goto(APP)
await sharedTab.locator('.side .ch', { hasText: 'general' }).click()
await sharedTab.locator('.body', { hasText: '읽음 확인용' }).waitFor()
await B.page.locator('.main .composer textarea').fill('탭 공유 테스트')
await B.page.keyboard.press('Enter')
await sharedTab.locator('.body', { hasText: '탭 공유 테스트' }).waitFor()
await sharedTab.locator('.main .composer textarea').fill('두 번째 탭에서 보냄')
await sharedTab.keyboard.press('Enter')
await B.page.locator('.body', { hasText: '두 번째 탭에서 보냄' }).waitFor()
assert.equal(sharedSockets, 0, 'the second tab opened no WebSocket')
await X.page.close()
for (let i = 0; i < 50 && sharedSockets === 0; i++) await new Promise(r => setTimeout(r, 200))
assert.equal(sharedSockets, 1, 'the second tab connected when the first closed')
await B.page.locator('.main .composer textarea').fill('새 주인에게')
await B.page.keyboard.press('Enter')
await sharedTab.locator('.body', { hasText: '새 주인에게' }).waitFor()
await sharedTab.getByRole('button', { name: '로그아웃' }).click() // sign this device out, so later scenarios do not meet it
await sharedTab.getByRole('button', { name: '로그인' }).waitFor()
await X.ctx.close()
console.log('✓ tabs share one WebSocket; the next tab takes over when the owner closes')

// ---------------- phase 2
// every confirmation is the app's own dialog now: a native one would fail the run
const noNativeDialogs = page => page.on('dialog', d => { errors.push(`native ${d.type()} dialog: ${d.message()}`); void d.dismiss() })
noNativeDialogs(A.page)
noNativeDialogs(B.page)
const answer = (page, button, fill) => (async () => {
  const dlg = page.getByRole('dialog')
  if (fill !== undefined) await dlg.getByRole('textbox').fill(fill)
  await dlg.getByRole('button', { name: button, exact: true }).click()
  await dlg.waitFor({ state: 'detached' })
})()
const msgRow = (page, text) => page.locator('.feed .msg', { has: page.locator('.body', { hasText: text }) }).first()
async function act(page, text, label) {
  const row = msgRow(page, text)
  await row.hover()
  await row.getByRole('button', { name: label, exact: true }).click()
}

// reactions: Bob reacts, Alice adds hers by clicking the pill, then takes it back
await act(B.page, '안녕하세요', '리액션')
await msgRow(B.page, '안녕하세요').getByRole('button', { name: '리액션 👍' }).click()
await msgRow(A.page, '안녕하세요').locator('.re', { hasText: '👍 1' }).waitFor()
await msgRow(A.page, '안녕하세요').locator('.re', { hasText: '👍' }).click()
await msgRow(B.page, '안녕하세요').locator('.re', { hasText: '👍 2' }).waitFor()
await msgRow(A.page, '안녕하세요').locator('.re', { hasText: '👍' }).click()
await msgRow(B.page, '안녕하세요').locator('.re', { hasText: '👍 1' }).waitFor()
console.log('✓ reactions add/toggle, live on both sides')

// edit
await act(A.page, '안녕하세요', '편집')
await A.page.getByLabel('메시지 편집').fill('안녕하세요 (수정됨) **굵게**')
await A.page.keyboard.press('Enter')
await msgRow(B.page, '(수정됨)').locator('.edited').waitFor()
console.log('✓ edit shows on the other side')

// thread
await act(B.page, '(수정됨)', '스레드에 답글')
await B.page.locator('.thread-panel textarea').fill('스레드 답글입니다')
await B.page.keyboard.press('Enter')
await B.page.locator('.thread-panel .body', { hasText: '스레드 답글입니다' }).waitFor()
await msgRow(A.page, '(수정됨)').getByRole('button', { name: /답글 1개/ }).click()
await A.page.locator('.thread-panel .body', { hasText: '스레드 답글입니다' }).waitFor()
assert.equal(await A.page.locator('.main .feed .body', { hasText: '스레드 답글입니다' }).count(), 0, 'reply not in main timeline')
await A.page.locator('.thread-panel textarea').fill('스레드에서 앨리스')
await A.page.keyboard.press('Enter')
await B.page.locator('.thread-panel .body', { hasText: '스레드에서 앨리스' }).waitFor()
await msgRow(A.page, '(수정됨)').hover()
await A.page.screenshot({ path: `${shots}/orbits-thread.png` })
await A.page.getByRole('button', { name: '스레드 닫기' }).click()
await B.page.getByRole('button', { name: '스레드 닫기' }).click()
console.log('✓ thread: open, reply both ways, replies stay out of the main timeline')

// mention autocomplete
const composerA = A.page.locator('.main .composer textarea')
await composerA.click()
await composerA.pressSequentially('@밥', { delay: 40 })
await A.page.locator('.suggest button', { hasText: '@밥' }).waitFor()
await A.page.keyboard.press('Enter')
await A.page.locator('.main .draft-highlights mark', { hasText: '@밥' }).waitFor()
await A.page.locator('.side').getByRole('button', { name: '설정', exact: true }).click()
await composerA.waitFor({ state: 'detached' })
await A.page.locator('.side .ch', { hasText: 'general' }).click()
assert.equal(await composerA.inputValue(), '@밥 ')
await A.page.locator('.main .draft-highlights mark', { hasText: '@밥' }).waitFor()
await composerA.press('Control+End')
await composerA.pressSequentially('확인 부탁해요', { delay: 10 })
await A.page.keyboard.press('Enter')
await B.page.locator('.msg.hl .mention', { hasText: '@밥' }).waitFor()
assert.equal(await composerA.inputValue(), '')
const mentionProfile = A.page.getByRole('dialog', { name: '프로필', exact: true })
await msgRow(A.page, '확인 부탁해요').getByRole('button', { name: '@밥', exact: true }).click()
await mentionProfile.getByText(`@${bobHandle}`, { exact: true }).waitFor()
await mentionProfile.getByRole('button', { name: '메시지', exact: true }).waitFor()
await A.page.keyboard.press('Escape')
await mentionProfile.waitFor({ state: 'detached' })
console.log('✓ mention autocomplete and highlight; clicking @user opens their profile and DM action')

// delete
const deletedPlainSeq = await msgRow(B.page, '확인 부탁해요').getAttribute('data-seq')
await act(A.page, '확인 부탁해요', '삭제')
await answer(A.page, '삭제')
await B.page.locator(`.msg[data-seq="${deletedPlainSeq}"]`).waitFor({ state: 'detached' })
console.log('✓ delete removes a message without a thread')

// topic
await A.page.getByRole('button', { name: '주제 추가' }).click()
await A.page.getByLabel('주제').fill('팀 공지와 잡담')
await A.page.keyboard.press('Enter')
await B.page.locator('.top .topic', { hasText: '팀 공지와 잡담' }).waitFor()
console.log('✓ topic')

// channel browser + join; Bob leaves again
await A.page.getByRole('button', { name: '채널 만들기' }).click()
await A.page.getByPlaceholder('새 채널 이름').fill('random')
await A.page.keyboard.press('Enter')
await A.page.getByText('# random').first().waitFor()
await B.page.getByRole('button', { name: '채널 찾아보기' }).click()
await B.page.locator('.chan-row', { hasText: 'random' }).getByRole('button', { name: '참여' }).click()
await B.page.locator('.top b', { hasText: '# random' }).waitFor()
await A.page.getByText('밥 님이 참여했습니다').waitFor()
await A.page.locator('.main .composer textarea').fill('이 채널 참고: #gen')
await A.page.getByRole('option', { name: '#general' }).waitFor()
await A.page.keyboard.press('Tab')
await A.page.locator('.main .draft-highlights mark', { hasText: '#general' }).waitFor()
await A.page.keyboard.press('Enter')
await B.page.locator('.body').getByRole('button', { name: '#general' }).click()
await B.page.locator('.top b', { hasText: '# general' }).waitFor()
console.log('✓ channel mention: # autocomplete and opens the linked channel')

// ORB-45: an unread channel moves above read ones (general, open here, counts as read); opened, it goes back to name order
const channelOrder = async () => (await B.page.locator('.side .nav .ch .nm').allTextContents()).slice(0, 2)
await A.page.locator('.main .composer textarea').fill('안 읽은 채널이 먼저')
await A.page.keyboard.press('Enter')
await B.page.locator('.side .nav .ch.unread', { hasText: 'random' }).waitFor()
assert.deepEqual(await channelOrder(), ['random', 'general'])
await B.page.locator('.side .ch', { hasText: 'random' }).click()
await B.page.locator('.body', { hasText: '안 읽은 채널이 먼저' }).waitFor()
await B.page.waitForFunction(() => document.querySelector('.side .nav .ch .nm')?.textContent === 'general')
console.log('✓ unread channels first, read ones in name order')

const thumbnailUrl = 'https://example.org/thumbnail-test'
const thumbnailTitle = Buffer.from('Preview title long enough to exceed the maximum width of the link card')
const thumbnailMime = Buffer.from('image/png')
const thumbnailPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAAZ/qX0AAAAASUVORK5CYII=', 'base64')
const mockThumbnail = page => page.route('**/v1/link-preview', route => route.request().postData()?.includes(thumbnailUrl)
  ? route.fulfill({ contentType: 'application/x-protobuf', body: Buffer.concat([
    Buffer.from([10, thumbnailTitle.length]), thumbnailTitle, Buffer.from([18, thumbnailMime.length]), thumbnailMime,
    Buffer.from([26, thumbnailPng.length]), thumbnailPng,
  ]) }) : route.continue())
await mockThumbnail(B.page)
await A.page.locator('.main .composer textarea').fill(thumbnailUrl)
await A.page.keyboard.press('Enter')
const linkCard = B.page.locator('.link-thumbnail', { hasText: 'Preview title' })
await linkCard.locator('img').waitFor()
assert.equal(await linkCard.locator('a').getAttribute('href'), thumbnailUrl)
assert.ok(await linkCard.evaluate(el => el.querySelector('img').getBoundingClientRect().left > el.querySelector('b').getBoundingClientRect().right), 'thumbnail to the right of the title')
console.log('✓ link thumbnails display the server-proxied raster image and original URL')
if (process.env.ORBITS_E2E_NETWORK === '1') { // reaches the real site: opt in
  const random = (await json('POST', '/v1/rpc', aliceToken, { reqId: '9', listConversations: {} })).conversations.conversations.find(c => c.name === 'random')
  const yt = await json('POST', '/v1/link-preview', aliceToken, { conversationId: random.id, url: 'https://youtu.be/dQw4w9WgXcQ' })
  assert.ok(yt.title && yt.image && yt.imageMime === 'image/jpeg', `YouTube preview: ${JSON.stringify({ ...yt, image: yt.image?.length })}`)
  console.log(`✓ YouTube preview through redirects and a large page: ${yt.title}`)
}

await A.page.locator('.main .composer textarea').fill('주소만: example.org/bare')
await A.page.keyboard.press('Enter')
const bare = B.page.locator('.body a', { hasText: 'example.org/bare' })
await bare.waitFor()
assert.equal(await bare.getAttribute('href'), 'https://example.org/bare')
console.log('✓ bare domains on known TLDs become links')

await B.page.getByRole('button', { name: '설정', exact: true }).click()
await B.page.getByLabel('이 워크스페이스에서 쓰는 이름').fill('밥 (설정)')
await B.page.getByLabel('이 워크스페이스에서 쓰는 이름').press('Enter')
await B.page.locator('.side .me .profile-name', { hasText: '밥 (설정)' }).waitFor()
await B.page.getByLabel('이 워크스페이스에서 쓰는 이름').fill('')
await B.page.getByLabel('이 워크스페이스에서 쓰는 이름').press('Enter')
await B.page.locator('.side .me .profile-name', { hasText: /^밥$/ }).waitFor()
console.log('✓ the sidebar name follows profile changes')

await B.page.locator('.side .ch', { hasText: 'random' }).click()
await B.page.getByRole('button', { name: 'Orbits Directory' }).click()
await B.page.locator('.top b', { hasText: '# random' }).waitFor({ state: 'detached' })
await B.page.getByRole('button', { name: 'Startup Meme Lab' }).click()
await B.page.locator('.top b', { hasText: '# random' }).waitFor()
console.log('✓ switching back to a workspace reopens the conversation last viewed there')

await B.page.getByLabel('대화 메뉴').click()
await B.page.getByRole('button', { name: '나가기' }).click()
await answer(B.page, '나가기')
await B.page.locator('.side .ch', { hasText: 'random' }).waitFor({ state: 'detached' })
await A.page.getByText('밥 님이 나갔습니다').waitFor()
console.log('✓ browse, join, leave')

// Bob opens Alice's profile from a message and starts a DM; reopening must not create a second DM.
await A.page.locator('.side .ch', { hasText: 'general' }).click()
await B.page.locator('.side .ch', { hasText: 'general' }).click()
const profile = B.page.getByRole('dialog', { name: '프로필', exact: true })
const author = B.page.locator('.main .who').getByRole('button', { name: '앨리스', exact: true }).last()
await author.click()
await profile.getByText(`@alice${run}`, { exact: true }).waitFor()
assert.equal(await profile.getByText(`alice${run}@ex.com`, { exact: true }).count(), 0)
await B.page.keyboard.press('Escape')
await profile.waitFor({ state: 'detached' })
// ORB-43: the timeline avatar shows the author's presence, in words as well as colour
// (a headless page may count as idle: online or away, but a status the server reported, never a guess)
const authorAvatar = B.page.locator('.main').getByRole('button', { name: /^앨리스 프로필 보기 \((온라인|자리 비움)\)$/ }).last()
await authorAvatar.locator('.pres.on[title="온라인"], .pres.away[title="자리 비움"]').waitFor()
await authorAvatar.click()
await profile.getByText(`@alice${run}`, { exact: true }).waitFor()
await profile.getByRole('button', { name: '메시지', exact: true }).waitFor()
await B.page.keyboard.press('Escape')
await profile.waitFor({ state: 'detached' })
await B.page.locator('.side .me').getByRole('button', { name: '밥', exact: true }).click()
await profile.getByText(`@${bobHandle}`, { exact: true }).waitFor()
assert.equal(await profile.getByRole('button', { name: '메시지', exact: true }).count(), 0, 'no self-DM action')
await profile.getByRole('button', { name: '닫기', exact: true }).click()
await author.press('Enter')
await profile.getByRole('button', { name: '메시지', exact: true }).click()
await profile.waitFor({ state: 'detached' })
await B.page.locator('.top b', { hasText: '앨리스' }).waitFor()
await B.page.locator('.main .composer textarea').fill('디엠입니다')
await B.page.keyboard.press('Enter')
await A.page.locator('.side .ch.unread', { hasText: '밥' }).locator('.n', { hasText: '1' }).waitFor()
await B.page.locator('.side .ch', { hasText: 'general' }).click()
await B.page.getByRole('button', { name: '새 메시지' }).click()
await B.page.getByLabel('멤버 찾기').fill('앨')
await B.page.locator('.picker .ch', { hasText: '앨리스' }).click()
await B.page.getByRole('button', { name: '대화 시작' }).click()
await B.page.locator('.body', { hasText: '디엠입니다' }).waitFor()
assert.equal(await B.page.locator('.side .ch', { hasText: '앨리스' }).count(), 1, 'one DM')
await A.page.locator('.side .ch', { hasText: '밥' }).click()
await A.page.locator('.body', { hasText: '디엠입니다' }).waitFor()
await A.page.locator('.side .ch.unread', { hasText: '밥' }).waitFor({ state: 'detached' })
console.log('✓ member profile opens from the author name, hides email, and starts a DM without duplicates')

await msgRow(A.page, '디엠입니다').getByRole('button', { name: '밥', exact: true }).click()
const bobProfile = A.page.getByRole('dialog', { name: '프로필', exact: true })
await bobProfile.getByRole('button', { name: '사용자 차단' }).click()
await bobProfile.waitFor({ state: 'detached' }) // the message that opened it is hidden
await A.page.getByText('이 다이렉트 메시지에는 보낼 수 없습니다').waitFor()
assert.equal(await A.page.locator('.main .body', { hasText: '디엠입니다' }).count(), 0)
await A.page.locator('.side .ch', { hasText: 'general' }).click()
await B.page.locator('.side .ch', { hasText: 'general' }).click()
await B.page.locator('.main .composer textarea').fill('공유 채널 차단 테스트')
await B.page.keyboard.press('Enter')
await B.page.locator('.msg:not(.pending) .body', { hasText: '공유 채널 차단 테스트' }).waitFor()
await A.page.reload()
await A.page.locator('.top b', { hasText: '# general' }).waitFor()
assert.equal(await A.page.locator('.main .body', { hasText: '공유 채널 차단 테스트' }).count(), 0)
await A.page.getByRole('button', { name: '설정', exact: true }).click()
await A.page.getByRole('tab', { name: '계정', exact: true }).click()
const blockList = A.page.locator('section').filter({ has: A.page.getByRole('heading', { name: '차단한 사용자' }) })
await blockList.getByText(`@${bobHandle}`, { exact: true }).waitFor()
await blockList.getByRole('button', { name: '차단 해제' }).click()
await blockList.getByText('차단한 사용자가 없습니다').waitFor()
await A.page.locator('.side .ch', { hasText: 'general' }).click()
await A.page.locator('.main .body', { hasText: '공유 채널 차단 테스트' }).waitFor()
console.log('✓ personal blocks hide DM and shared channel messages, persist through reload, and can be removed from settings')

// attachments: an image (thumbnail made locally) and a plain file, uploaded straight to S3
const png = Buffer.from((await A.page.evaluate(() => {
  const c = document.createElement('canvas'); c.width = 1600; c.height = 1000
  const g = c.getContext('2d'), gr = g.createLinearGradient(0, 0, 1600, 1000)
  gr.addColorStop(0, '#3b4a7a'); gr.addColorStop(0.5, '#7c6cff'); gr.addColorStop(1, '#e48ab8')
  g.fillStyle = gr; g.fillRect(0, 0, 1600, 1000)
  for (let i = 0; i < 4000; i++) { g.fillStyle = `hsl(${i % 360} 70% 60%)`; g.fillRect((i * 97) % 1600, (i * 53) % 1000, 6, 6) }
  return c.toDataURL('image/png')
})).split(',')[1], 'base64')
await A.page.locator('.main .composer input[type=file]').setInputFiles([
  { name: 'photo.png', mimeType: 'image/png', buffer: png },
  { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello attachment') },
])
await A.page.locator('.main .up.done').nth(1).waitFor({ timeout: 20000 })
await A.page.locator('.main .composer textarea').fill('사진이에요')
await A.page.keyboard.press('Enter')
const img = B.page.locator('.msg', { hasText: '사진이에요' }).locator('.att-img img.in')
await img.waitFor({ timeout: 20000 })
const natural = await img.evaluate(el => [el.naturalWidth, el.naturalHeight])
assert.ok(natural[0] === 720 && natural[1] === 450, `thumbnail, got ${natural}`)
assert.ok((await B.page.locator('.msg', { hasText: '사진이에요' }).locator('.att-img').getAttribute('style')).includes('data:image/png'), 'blurhash placeholder')
await img.click()
const big = B.page.locator('.lightbox img')
await big.waitFor()
await B.page.waitForFunction(() => document.querySelector('.lightbox img')?.naturalWidth === 1600)
await B.page.keyboard.press('Escape')
let releaseDownload
const downloadStarted = new Promise(resolve => { releaseDownload = resolve })
const notesRequest = url => url.href.startsWith(`${OBJECT_STORE}/`) && url.href.includes('notes.txt')
await B.page.route(notesRequest, async route => { await downloadStarted; await route.continue() }, { times: 1 })
const req = B.ctx.waitForEvent('request', r => notesRequest(new URL(r.url())))
await B.page.locator('.msg', { hasText: '사진이에요' }).getByRole('button', { name: /notes\.txt/ }).click()
try { await B.page.getByRole('progressbar', { name: 'notes.txt 다운로드 중' }).waitFor() } finally { releaseDownload() }
const fileText = await (await fetch((await req).url())).text()
assert.equal(fileText, 'hello attachment')
const shelf = B.page.getByRole('complementary', { name: '다운로드 목록' })
const savedNotes = shelf.locator('.download-status', { hasText: 'notes.txt' }).first()
await savedNotes.getByText('브라우저로 다운로드를 넘겼습니다').waitFor()
assert.ok((await savedNotes.getByRole('link', { name: '파일 열기' }).getAttribute('href')).startsWith('blob:'))
await savedNotes.getByRole('button', { name: '닫기' }).click()
await A.page.screenshot({ path: `${shots}/orbits-attach.png` })
for (const p of B.ctx.pages()) if (p !== B.page) await p.close()
console.log('✓ attachments: image thumbnail + blurhash + original in lightbox, file download')

// ORB-48: several images in one message are one slide at a time, and the lightbox pages through them
await A.page.locator('.main .composer input[type=file]').setInputFiles(['a', 'b', 'c'].map(n => ({ name: `slide-${n}.png`, mimeType: 'image/png', buffer: png })))
await A.page.locator('.main .up.done').nth(2).waitFor({ timeout: 20000 })
await A.page.locator('.main .composer textarea').fill('사진 세 장')
await A.page.keyboard.press('Enter')
const slides = B.page.locator('.msg', { hasText: '사진 세 장' }).locator('.att-slides')
await slides.waitFor({ timeout: 20000 })
assert.equal(await slides.locator('.att-slide').count(), 3)
await slides.locator('.att-count', { hasText: '1 / 3' }).waitFor()
assert.equal(await slides.getByRole('button', { name: '이전 사진' }).count(), 0)
await slides.getByRole('button', { name: '다음 사진' }).click()
await slides.locator('.att-count', { hasText: '2 / 3' }).waitFor()
await slides.locator('.att-slide').nth(1).locator('img.in').click()
await B.page.locator('.lightbox .lb-bar', { hasText: '2 / 3 · slide-b.png' }).waitFor()
await B.page.keyboard.press('ArrowRight')
await B.page.locator('.lightbox .lb-bar', { hasText: '3 / 3 · slide-c.png' }).waitFor()
assert.equal(await B.page.locator('.lightbox').getByRole('button', { name: '다음 사진' }).count(), 0)
await B.page.keyboard.press('Escape')
await B.page.locator('.lightbox').waitFor({ state: 'detached' })
await B.page.screenshot({ path: `${shots}/orbits-slides.png` })
console.log('✓ image slides: one at a time, arrows and counter; the lightbox pages through the message\'s images')

// agents: the backend's example agent streams replies with feedback buttons (CG 14)
const botRes = await json('POST', `/v1/workspaces/${ws.id}/bots`, aliceToken, { handle: `agent${run}`, displayName: '에이전트' })
const botId = botRes.bot.user.id
await json('POST', '/v1/rpc', aliceToken, { reqId: '900', createConversation: { kind: 'CHANNEL', name: 'agent', workspaceId: ws.id, memberIds: [bobId, botId] } })
const agentPath = fileURLToPath(new URL('../../orbits/examples/agent/agent.mjs', import.meta.url))
const agent = spawn('node', [agentPath], { env: { ...process.env, ORBITS_TOKEN: botRes.token, ORBITS_URL: `${API.replace(/^http/, 'ws')}/v1/ws` }, stdio: 'ignore' })
await B.page.locator('.side .ch', { hasText: 'agent' }).click()
await new Promise(r => setTimeout(r, 1000)) // agent connects
await B.page.locator('.main .composer textarea').fill('안녕 봇')
await B.page.keyboard.press('Enter')
await B.page.locator('.typing', { hasText: '에이전트 생각 중…' }).waitFor()
const bubble = B.page.locator('.msg.streaming')
await bubble.locator('.body', { hasText: 'You said' }).waitFor()
await bubble.locator('.caret').waitFor()
await B.page.waitForTimeout(1200)
await B.page.screenshot({ path: `${shots}/orbits-stream.png` })
await B.page.locator('.msg:not(.streaming)', { hasText: 'Press Stop' }).locator('.tag', { hasText: 'APP' }).waitFor({ timeout: 20000 })
await bubble.waitFor({ state: 'detached' })
console.log('✓ agent: thinking indicator, live stream bubble, swapped for the stored message')
await B.page.screenshot({ path: `${shots}/orbits-blocks.png` })
await B.page.getByRole('button', { name: '👍 Helpful' }).click()
await B.page.locator('.body', { hasText: 'Thanks for the feedback' }).waitFor()
await B.page.getByRole('button', { name: '👍 Helpful' }).waitFor({ state: 'detached' })
console.log('✓ agent: button click reaches the bot, which edits its buttons away')
await B.page.locator('.main .composer textarea').fill('멈춰봐')
await B.page.keyboard.press('Enter')
await bubble.locator('.body', { hasText: 'You said' }).waitFor()
await bubble.getByRole('button', { name: '■ 중지' }).click()
await B.page.locator('.msg:not(.streaming) .body', { hasText: '(stopped)' }).waitFor({ timeout: 20000 })
assert.equal(await bubble.count(), 0)
agent.kill()
await B.page.locator('.side .ch', { hasText: 'general' }).click()
console.log('✓ agent: Stop cancels the stream; the partial answer is stored')

// A member can discover a native agent live and reopen a single plaintext DM without a mention.
{
  const base = `/v1/workspaces/${ws.id}`
  const invite = await json('POST', `${base}/agent-runners`, aliceToken, { name: 'DM fixture' })
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 3072 })
  const runner = await json('POST', '/v1/agent-runners/pair', null, { code: invite.code, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') })
  await json('POST', '/v1/agent-runners/sync', runner.token, { catalog: { personalAgents: true } })
  await json('POST', `${base}/personal-agent-grants`, aliceToken, { handle: bobHandle, runnerId: invite.runner.id, model: 'fixture' })
  await json('PUT', '/v1/admin/server-policy', aliceToken, { publicServer: true, workspaceAgentEnabled: true })
  await json('PUT', base, aliceToken, { workspaceAgentEnabled: true }) // each workspace opts in
  const spec = { handle: `atlas${run}`, displayName: 'Atlas', model: 'fixture', runnerId: invite.runner.id }
  const atlas = await json('POST', `${base}/agents`, aliceToken, { ...spec, allowDms: true })
  const chat = B.page.locator('section[aria-label="에이전트 채팅"] .ch', { hasText: 'Atlas' })
  await chat.click()
  await B.page.locator('.top b', { hasText: 'Atlas' }).waitFor()
  await B.page.locator('.main .composer textarea').fill('첫 질문')
  await B.page.keyboard.press('Enter')
  await B.page.locator('.msg[data-seq] .body', { hasText: '첫 질문' }).waitFor()
  await B.page.locator('.side .ch', { hasText: 'general' }).click()
  await chat.click()
  await B.page.locator('.msg[data-seq] .body', { hasText: '첫 질문' }).waitFor()
  assert.equal(await B.page.locator('.side .ch', { hasText: 'Atlas' }).count(), 1)
  const token = await B.page.evaluate(() => localStorage.getItem('token'))
  const list = await json('POST', '/v1/rpc', token, { listConversations: {} })
  const matches = list.conversations.conversations.filter(c => c.kind === 'DM' && c.memberIds.includes(atlas.user.id))
  assert.equal(matches.length, 1)
  assert.ok(!matches[0].e2ee)
  await B.page.locator('.side .ch', { hasText: 'general' }).click()
  console.log('✓ Agent chats: member discovery, first message, plaintext DM reuse without duplicate rows')

  await B.page.bringToFront()
  const decision = `결정: 금요일에 출시합니다 ${run}`
  // Keep #general's sender grouping intact for the bubble test below.
  const channel = list.conversations.conversations.find(c => c.name === 'agent')
  const posted = await json('POST', '/v1/rpc', aliceToken, { send: { conversationId: channel.id, clientMsgId: '9601', plain: { message: { content: { text: decision } } } } })
  const mine = B.page.getByRole('button', { name: '내 에이전트', exact: true })
  await mine.click()
  const editor = B.page.getByRole('dialog', { name: '내 에이전트' })
  const remove = editor.getByRole('button', { name: '삭제', exact: true })
  await editor.locator('[name=name]').fill('Personal fixture')
  assert.equal(await remove.count(), 0)
  await editor.getByLabel('일시 중지').check()
  await editor.getByRole('button', { name: '저장' }).click()
  await editor.waitFor({ state: 'detached' })
  assert.equal((await json('GET', `${base}/personal-agent`, token)).paused, true)
  await mine.click()
  await editor.locator('[name=name]').fill('') // An invalid draft must not block deletion.
  const confirm = B.page.getByRole('dialog', { name: '에이전트를 삭제할까요? 지금까지 에이전트와 대화한 내용은 모두 남습니다.' })
  await remove.click()
  await confirm.getByRole('button', { name: '취소' }).click()
  assert.equal(await editor.locator('[name=name]').inputValue(), '')
  assert.equal((await json('GET', `${base}/personal-agent`, token)).displayName, 'Personal fixture')
  await remove.click()
  await confirm.getByRole('button', { name: '삭제' }).click()
  await editor.waitFor({ state: 'detached' })
  assert.ok(!(await json('GET', `${base}/personal-agent`, token)).user)
  // Recreate under the same grant so the admin expulsion below still removes a live account.
  await mine.click()
  await editor.getByLabel('일시 중지').check()
  await editor.getByRole('button', { name: '저장' }).click()
  await editor.waitFor({ state: 'detached' })
  console.log('✓ My agent: cancel preserves the draft, confirm deletes only an existing agent and keeps approval')
  const assistant = B.page.locator('section[aria-label="에이전트 채팅"] .ch', { hasText: '워크스페이스 에이전트' })
  await assistant.click()
  await B.page.locator('.top b', { hasText: '워크스페이스 에이전트' }).waitFor()
  await B.page.locator('.main .composer textarea').fill('금요일 출시 결정 알려줘')
  await B.page.keyboard.press('Enter')
  const answer = B.page.locator('.msg[data-seq] .body', { hasText: decision })
  await answer.waitFor()
  assert.equal(new URL(await answer.locator('a').first().getAttribute('href')).search, `?c=${channel.id}&seq=${posted.sendResult.seq}`)
  await B.page.locator('.side .ch', { hasText: 'general' }).click()
  await assistant.click()
  await answer.waitFor()
  assert.equal(await assistant.count(), 1)
  // No provider runs here: add the disclosure fields (5: window 77, 6: provider, 7: consent) and answer the consent call.
  let consent = 0
  await B.page.route('**/agent-chats', async route => {
    const reply = await route.fetch()
    await route.fulfill({ status: reply.status(), contentType: reply.headers()['content-type'],
      body: Buffer.concat([await reply.body(), Buffer.from([0x28, 77, 0x32, 6]), Buffer.from('OpenAI'), Buffer.from([0x38, consent])]) })
  })
  await B.page.route('**/v1/me', async route => {
    if (route.request().method() !== 'PUT') return route.continue()
    consent = route.request().postDataBuffer().includes('OpenAI') ? 1 : 2
    await route.continue()
  })
  await B.page.reload()
  await assistant.click()
  const scope = B.page.locator('.main .assistant-scope')
  const assistantId = (await json('GET', `${base}/agent-chats`, token)).workspaceAgentId
  const sentWindow = async text => {
    await B.page.locator('.main .composer textarea').fill(text)
    await B.page.keyboard.press('Enter')
    await B.page.locator('.msg[data-seq] .body', { hasText: text }).first().waitFor()
    const dms = (await json('POST', '/v1/rpc', token, { listConversations: {} })).conversations.conversations
    const dm = dms.find(c => c.kind === 'DM' && c.workspaceId === ws.id && c.memberIds.includes(assistantId))
    const events = (await json('POST', '/v1/rpc', token, { getHistory: { conversationId: dm.id } })).events.events
    return events.find(e => e.plain?.message?.content?.text === text).plain.message.workspaceAnswersSince ?? '0'
  }
  await scope.getByText('질문을 OpenAI에 보낼까요?').waitFor()
  await B.page.screenshot({ path: `${shots}/ai-consent.png` })
  assert.equal(await sentWindow('동의 전 질문'), '0')
  await scope.getByRole('button', { name: '동의하고 사용' }).click()
  await scope.getByText('OpenAI에 전송합니다').waitFor()
  assert.equal(await sentWindow('동의한 질문'), '77')
  await B.page.locator('.side').getByRole('button', { name: '설정', exact: true }).click()
  await B.page.getByRole('tab', { name: '계정' }).click()
  const toggle = B.page.getByLabel('질문을 OpenAI에 전송')
  assert.equal(await toggle.isChecked(), true)
  await toggle.click()
  await B.page.waitForFunction(() => [...document.querySelectorAll('.settings input[type=checkbox]')].some(i => i.closest('label').textContent.includes('OpenAI') && !i.checked))
  await B.page.screenshot({ path: `${shots}/ai-consent-settings.png` })
  await assistant.click()
  await scope.getByText('이 서버에서').waitFor()
  assert.equal(await scope.getByRole('button').count(), 0) // asked once
  assert.equal(await sentWindow('중지한 질문'), '0')
  await B.page.unroute('**/agent-chats')
  await B.page.unroute('**/v1/me')
  console.log('✓ Workspace agent: asks once, Settings turns it off, and nothing is marked for the provider without consent')
  await B.page.getByRole('button', { name: '워크스페이스 주요 대화' }).click()
  const link = B.page.getByRole('link', { name: decision })
  await link.waitFor({ timeout: 45000 })
  assert.equal(new URL(await link.getAttribute('href')).search, `?c=${channel.id}&seq=${posted.sendResult.seq}`)
  await link.click()
  await B.page.locator('.msg[data-seq] .body', { hasText: decision }).waitFor()
  await B.page.locator('.side .ch', { hasText: 'general' }).click()
  await json('PUT', '/v1/admin/server-policy', aliceToken, { publicServer: true, workspaceAgentEnabled: false })
  await json('DELETE', `${base}/personal-agent-grants/${bobId}`, aliceToken)
  await mine.waitFor({ state: 'detached' })
  console.log('✓ Agent chats: personal approval and expulsion, local workspace recap and source link')
}

// E2EE (CG 13): an encrypted DM, real MLS in both browsers, the server only ever holds ciphertext
await A.page.getByRole('button', { name: '새 메시지' }).click()
await A.page.getByLabel('멤버 찾기').fill('밥')
await A.page.locator('.inline-form .e2ee-opt input').check()
await A.page.locator('.picker .ch', { hasText: '밥' }).click()
await A.page.getByRole('button', { name: '대화 시작' }).click()
await A.page.locator('.top b', { hasText: '밥' }).waitFor()
await A.page.locator('.main .composer textarea[placeholder^="🔒"]').fill('비밀 메시지 🔐 **굵게**')
await A.page.keyboard.press('Enter')
await A.page.locator('.msg:not(.pending) .body', { hasText: '비밀 메시지' }).waitFor()
await B.page.locator('.side .ch', { hasText: '🔒 앨리스' }).click()
await B.page.locator('.body strong', { hasText: '굵게' }).waitFor()
await msgRow(B.page, '비밀 메시지').getByRole('button', { name: '앨리스', exact: true }).click()
await profile.getByRole('button', { name: '암호화 DM 열기', exact: true }).click()
await profile.waitFor({ state: 'detached' })
assert.equal(await B.page.locator('.side .ch', { hasText: '🔒 앨리스' }).count(), 1, 'reuses the encrypted DM')
await B.page.locator('.main .composer textarea[placeholder^="🔒"]').fill('암호화 답장')
await B.page.keyboard.press('Enter')
await A.page.locator('.body', { hasText: '암호화 답장' }).waitFor()
await act(B.page, '암호화 답장', '편집')
await B.page.getByLabel('메시지 편집').fill('암호화 답장 (고침)')
await B.page.keyboard.press('Enter')
await msgRow(A.page, '(고침)').locator('.edited').waitFor()
await act(A.page, '비밀 메시지', '리액션')
await msgRow(A.page, '비밀 메시지').getByRole('button', { name: '리액션 🔥' }).click()
await msgRow(B.page, '비밀 메시지').locator('.re', { hasText: '🔥 1' }).waitFor()
assert.equal(await B.page.locator('.main [aria-label="메시지 신고"]').count(), 0, 'encrypted messages cannot be reported')
await B.page.screenshot({ path: `${shots}/p6-e2ee.png` })
const e2eeConv = (await json('POST', '/v1/rpc', aliceToken, { reqId: '950', listConversations: {} })).conversations.conversations.find(c => c.e2ee)
const stored = await json('POST', '/v1/rpc', aliceToken, { reqId: '951', getHistory: { conversationId: e2eeConv.id } })
const raw = JSON.stringify(stored)
assert.ok(stored.events.events.some(e => e.ciphertext) && stored.events.events.some(e => e.mlsCommit), 'ciphertext and a commit on the server')
assert.ok(!stored.events.events.some(e => e.plain) && !raw.includes(Buffer.from('비밀').toString('base64').slice(0, 8)), 'no plaintext on the server')
console.log('✓ e2ee: encrypted DM both ways, edit and reaction inside MLS, server holds only ciphertext')
await B.page.reload()
await B.page.locator('.side .ch', { hasText: '🔒 앨리스' }).click()
await B.page.locator('.body', { hasText: '(고침)' }).waitFor()
await B.page.locator('.body strong', { hasText: '굵게' }).waitFor()
await A.page.locator('.main .composer textarea').fill('새로고침 후에도')
await A.page.keyboard.press('Enter')
await B.page.locator('.body', { hasText: '새로고침 후에도' }).waitFor()
const tab2 = await B.ctx.newPage()
await tab2.goto(APP)
await tab2.locator('.side .ch', { hasText: '🔒 앨리스' }).click()
await tab2.getByText('다른 탭이나 창에서 암호화 대화를 처리하고 있습니다').waitFor()
await tab2.close()
await A.page.locator('.side .ch', { hasText: 'general' }).click()
await B.page.locator('.side .ch', { hasText: 'general' }).click()
console.log('✓ e2ee: plaintext kept across reload, decrypts after reload, one tab owns the MLS state')

// E2EE attachments: encrypted before upload, decrypted after download; delete redacts the server's copy
await A.page.locator('.side .ch', { hasText: '🔒 밥' }).click()
await B.page.locator('.side .ch', { hasText: '🔒 앨리스' }).click()
await A.page.locator('.main .composer input[type=file]').setInputFiles([
  { name: 'secret-photo.png', mimeType: 'image/png', buffer: png },
  { name: 'secret-notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello e2ee file') },
])
await A.page.locator('.main .up.done').nth(1).waitFor({ timeout: 20000 })
await A.page.locator('.main .composer textarea').fill('암호화 첨부')
await A.page.keyboard.press('Enter')
const encImg = B.page.locator('.msg', { hasText: '암호화 첨부' }).locator('.att-img img.in')
await encImg.waitFor({ timeout: 20000 })
assert.deepEqual(await encImg.evaluate(el => [el.naturalWidth, el.naturalHeight, el.src.startsWith('blob:')]), [720, 450, true])
await encImg.click()
await B.page.waitForFunction(() => document.querySelector('.lightbox img')?.naturalWidth === 1600)
await B.page.keyboard.press('Escape')
const dl = B.page.waitForEvent('download')
await B.page.locator('.msg', { hasText: '암호화 첨부' }).getByRole('button', { name: /secret-notes\.txt/ }).click()
const download = await dl
assert.equal(download.suggestedFilename(), 'secret-notes.txt')
assert.equal((await (await import('node:fs/promises')).readFile(await download.path(), 'utf8')), 'hello e2ee file')
const e2eeDm = (await json('POST', '/v1/rpc', aliceToken, { reqId: '955', listConversations: {} })).conversations.conversations.find(c => c.e2ee)
const onServer = JSON.stringify(await json('POST', '/v1/rpc', aliceToken, { reqId: '956', getHistory: { conversationId: e2eeDm.id } }))
assert.ok(!onServer.includes('secret-') && !onServer.includes('image/png'), 'no file names or types on the server')
console.log('✓ e2ee attachments: encrypted upload, decrypted thumbnail, original and download; nothing readable on the server')
const encSeq = await msgRow(B.page, '암호화 첨부').getAttribute('data-seq')
await act(A.page, '암호화 첨부', '삭제')
await answer(A.page, '삭제')
await B.page.locator(`.msg[data-seq="${encSeq}"]`).waitFor({ state: 'detached' })
for (let i = 0; ; i++) {
  const h = await json('POST', '/v1/rpc', aliceToken, { reqId: String(957 + i), getHistory: { conversationId: e2eeDm.id } })
  if (h.events.events.some(e => e.redacted)) break
  assert.ok(i < 20, 'the deleted message is redacted on the server')
  await new Promise(r => setTimeout(r, 300))
}
console.log('✓ e2ee delete: the server forgets the ciphertext (Redact)')

// E2EE pushes carry no content: the service worker decrypts them (with no tab: itself; with a tab: asks the tab)
await B.ctx.grantPermissions(['notifications'], { origin: APP })
const aliceId = (await json('GET', '/v1/me', aliceToken)).user.id
const latestCiphertext = async () => {
  const h = await json('POST', '/v1/rpc', aliceToken, { reqId: '990', getHistory: { conversationId: e2eeDm.id, limit: 5 } })
  return h.events.events.filter(e => e.ciphertext && e.senderId === aliceId).pop().seq
}
const push = seq => deliverPush(B.ctx, B.page, {
  kind: 'MESSAGE', workspaceId: ws.id, conversationId: e2eeDm.id, seq, senderId: aliceId, e2ee: true, collapseKey: `c:${e2eeDm.id}`,
})
const worker = B.ctx.serviceWorkers().find(w => w.url().endsWith('/sw.js'))
const shownBody = async () => {
  for (let i = 0; i < 50; i++) {
    const ns = await worker.evaluate(() => self.registration.getNotifications().then(ns => ns.map(n => [n.title, n.body])))
    if (ns.length) { await worker.evaluate(() => self.registration.getNotifications().then(ns => ns.forEach(n => n.close()))); return ns[0] }
    await new Promise(r => setTimeout(r, 200))
  }
  return null
}
await B.page.goto('about:blank') // no tab: the worker takes the E2EE lock and decrypts
await A.page.locator('.main .composer textarea').fill('푸시로 읽는 비밀 🔐')
await A.page.keyboard.press('Enter')
await A.page.locator('.msg:not(.pending) .body', { hasText: '푸시로 읽는 비밀' }).waitFor()
await push(await latestCiphertext())
assert.deepEqual(await shownBody(), ['앨리스', '푸시로 읽는 비밀 🔐'])
console.log('✓ e2ee push: decrypted by the service worker with no tab open')
await B.page.goto(APP)
await B.page.locator('.side .ch', { hasText: 'general' }).click()
const other = await B.ctx.newPage()
await other.goto('about:blank')
await other.bringToFront() // the app tab is in the background: it owns the MLS state, the worker asks it
await A.page.locator('.main .composer textarea').fill('탭이 대신 읽어줌')
await A.page.keyboard.press('Enter')
await A.page.locator('.msg:not(.pending) .body', { hasText: '탭이 대신 읽어줌' }).waitFor()
await push(await latestCiphertext())
assert.deepEqual(await shownBody(), ['앨리스', '탭이 대신 읽어줌'])
await other.close()
await B.page.bringToFront()
console.log('✓ e2ee push: decrypted by the open tab on the worker\'s request')
await B.page.locator('.side .ch', { hasText: '🔒 앨리스' }).click()
await B.page.locator('.body', { hasText: '푸시로 읽는 비밀' }).waitFor()
await B.page.locator('.body', { hasText: '탭이 대신 읽어줌' }).waitFor()
await A.page.locator('.main .composer textarea').fill('그 다음 메시지도')
await A.page.keyboard.press('Enter')
await B.page.locator('.body', { hasText: '그 다음 메시지도' }).waitFor()
console.log('✓ e2ee push: the app shows what the worker decrypted, and the MLS state carries on')

// ORB-47: a private channel (a named group) is listed with a lock, reaches Bob only once invited, and goes on removal
await A.page.getByRole('button', { name: '채널 만들기' }).click()
await A.page.getByPlaceholder('새 채널 이름').fill('skunkworks')
await A.page.getByRole('radio', { name: /^비공개:/ }).check()
await A.page.getByPlaceholder('새 채널 이름').press('Enter')
await A.page.locator('.top b', { hasText: 'skunkworks' }).getByRole('img', { name: '비공개 채널' }).waitFor()
await A.page.locator('.side .nav .ch', { hasText: 'skunkworks' }).getByRole('img', { name: '비공개 채널' }).waitFor()
await A.page.locator('.main .composer textarea').fill('초대받은 사람만')
await A.page.keyboard.press('Enter')
assert.equal(await B.page.locator('.side .ch', { hasText: 'skunkworks' }).count(), 0)
await A.page.locator('.members').getByRole('button', { name: '멤버 추가' }).click()
await A.page.getByLabel('멤버 찾기').fill('밥')
await A.page.locator('.dialog .picker .ch', { hasText: '밥' }).click()
await A.page.getByRole('button', { name: '추가', exact: true }).click()
await B.page.locator('.side .nav .ch', { hasText: 'skunkworks' }).getByRole('img', { name: '비공개 채널' }).click()
await B.page.locator('.body', { hasText: '초대받은 사람만' }).waitFor()
await A.page.locator('.members .mem', { hasText: '밥' }).hover()
await A.page.getByRole('button', { name: '밥 내보내기' }).click()
await answer(A.page, '내보내기')
await B.page.locator('.side .ch', { hasText: 'skunkworks' }).waitFor({ state: 'detached' })
console.log('✓ private channel: lock in the sidebar, invite opens it, removal closes it')

// ORB-53: a channel can start with members picked at creation; they have it without joining
await A.page.getByRole('button', { name: '채널 만들기' }).click()
await A.page.getByPlaceholder('새 채널 이름').fill('launch-team')
const channelDialog = A.page.getByRole('dialog', { name: '채널 만들기' })
await channelDialog.getByRole('radio', { name: /^공개:/, checked: true }).waitFor()
await channelDialog.getByLabel(/채널 설명/).fill('출시 일정 공유')
await channelDialog.getByRole('button', { name: '멤버 추가' }).click()
await A.page.getByLabel('멤버 찾기').fill('밥')
await A.page.locator('.picker .ch', { hasText: '밥' }).click()
await A.page.locator('.chip .av', { hasText: '밥' }).waitFor()
await A.page.locator('.picker-actions').getByRole('button', { name: '저장' }).click()
await channelDialog.locator('.chip .av', { hasText: '밥' }).waitFor()
assert.equal(await channelDialog.getByLabel(/채널 설명/).inputValue(), '출시 일정 공유')
await channelDialog.getByRole('button', { name: '채널 만들기' }).click()
await A.page.locator('.top .topic', { hasText: '출시 일정 공유' }).waitFor()
await A.page.locator('.top b', { hasText: '# launch-team' }).waitFor()
await B.page.locator('.side .ch', { hasText: 'launch-team' }).waitFor()
console.log('✓ channel created with an initial member')

// ORB-52: my chat is one per workspace, takes no members, and only I see it
await A.page.locator('.side .ch', { hasText: '나와의 채팅' }).click()
await A.page.locator('.top b', { hasText: '나와의 채팅' }).waitFor()
await A.page.locator('.main .composer textarea').fill('메모: 장보기')
await A.page.keyboard.press('Enter')
await A.page.locator('.msg:not(.pending):not(.failed) .body', { hasText: '메모: 장보기' }).waitFor()
assert.equal(await A.page.locator('.members').getByRole('button', { name: '멤버 추가' }).count(), 0)
await A.page.locator('.side .ch', { hasText: 'general' }).click()
await A.page.locator('.side .ch', { hasText: '나와의 채팅' }).click()
await A.page.locator('.body', { hasText: '메모: 장보기' }).waitFor()
assert.equal((await json('POST', '/v1/rpc', aliceToken, { reqId: '946', listConversations: {} })).conversations.conversations.filter(c => c.selfChat).length, 1)
assert.equal(await B.page.locator('.body', { hasText: '메모: 장보기' }).count(), 0)
await A.page.locator('.side .ch', { hasText: 'general' }).click()
console.log('✓ my chat: one per workspace, no members, private to me')

// ORB-50: chat bubbles are Alice's own choice for #general, synced to her other devices; Bob keeps the list
{
  await B.page.locator('.side .ch', { hasText: 'general' }).click()
  await B.page.locator('.main .composer textarea').fill('밥이 보낸 메시지')
  await B.page.keyboard.press('Enter')
  await A.page.locator('.side .ch', { hasText: 'general' }).click()
  await A.page.locator('.body', { hasText: '밥이 보낸 메시지' }).waitFor()
  // image-only messages from both: they follow the sender's side with no empty bubble above
  const sendImageOnly = async (page, name) => {
    await page.locator('.main .composer input[type=file]').setInputFiles({ name, mimeType: 'image/png', buffer: png })
    await page.locator('.main .up.done').first().waitFor({ timeout: 20000 })
    await page.locator('.main .composer button.send').click()
    await page.locator('.msg:not(.pending):not(.failed)').filter({ has: page.locator(`[aria-label*="${name}"]`) }).waitFor({ timeout: 20000 })
  }
  await sendImageOnly(B.page, 'bob-only.png')
  await sendImageOnly(A.page, 'alice-only.png')
  await mockThumbnail(A.page)
  await A.page.locator('.main .composer textarea').fill(`말풍선으로 보이나요 ${thumbnailUrl}`)
  await A.page.keyboard.press('Enter')
  await A.page.locator('.msg:not(.pending):not(.failed) .body', { hasText: '말풍선으로 보이나요' }).waitFor()
  await A.page.locator('.top details.menu summary').click()
  await A.page.getByRole('button', { name: '메시지 스타일…' }).click()
  const styleDialog = A.page.getByRole('dialog', { name: '메시지 스타일' })
  await styleDialog.locator('input[type=radio]:checked').waitFor()
  assert.ok(await styleDialog.getByLabel('목록').isChecked(), 'the list is the default')
  await styleDialog.getByLabel('말풍선').check()
  await styleDialog.getByRole('button', { name: '저장', exact: true }).click()
  await A.page.locator('.timeline-feed.bubbles').waitFor()
  const mine = A.page.locator('.timeline-feed.bubbles .msg.mine', { hasText: '말풍선으로 보이나요' })
  assert.equal(await mine.evaluate(el => getComputedStyle(el).flexDirection), 'row-reverse', 'my message on the right')
  await mine.locator('.link-thumbnail img').waitFor()
  assert.ok(await mine.evaluate(el => Math.abs(el.querySelector('.body').getBoundingClientRect().right - el.querySelector('.link-thumbnail a').getBoundingClientRect().right) < 1), 'my link card aligns with the right edge of my bubble')
  const imageRow = name => A.page.locator('.timeline-feed.bubbles .msg').filter({ has: A.page.locator(`[aria-label*="${name}"]`) })
  const bobImage = imageRow('bob-only.png'), aliceImage = imageRow('alice-only.png')
  assert.equal(await bobImage.locator('.body').count(), 0, 'no empty bubble above an image-only message')
  assert.equal(await aliceImage.locator('.body').count(), 0, 'no empty bubble above my image-only message')
  assert.ok(await aliceImage.evaluate(el => el.classList.contains('mine')))
  {
    const feed = await A.page.locator('.timeline-feed').boundingBox()
    const bobBox = await bobImage.locator('.att-img').boundingBox(), aliceBox = await aliceImage.locator('.att-img').boundingBox()
    assert.ok(bobBox.x - feed.x < feed.width / 3, "Bob's image on the left")
    assert.ok(feed.x + feed.width - (aliceBox.x + aliceBox.width) < feed.width / 6, 'my image on the right')
  }
  const theirs = A.page.locator('.timeline-feed.bubbles .msg:not(.mine)', { hasText: '밥이 보낸 메시지' })
  assert.equal(await theirs.evaluate(el => getComputedStyle(el).flexDirection), 'row', "Bob's message on the left")
  const feedBox = await A.page.locator('.timeline-feed').boundingBox()
  const theirBubble = await theirs.locator('.body').boundingBox(), myBubble = await mine.locator('.body').boundingBox()
  assert.ok(theirBubble.x - feedBox.x < feedBox.width / 3, "Bob's bubble starts on the left")
  assert.ok(feedBox.x + feedBox.width - (myBubble.x + myBubble.width) < feedBox.width / 3, 'my bubble ends on the right')
  assert.ok(await theirs.locator('.profile-avatar').isVisible(), "Bob's avatar is shown")
  assert.equal(await mine.locator('.profile-avatar:visible').count(), 0, 'no avatar on my own')
  await A.page.screenshot({ path: `${shots}/orbits-bubbles.png` })
  await theirs.hover()
  await theirs.getByRole('button', { name: '메시지 신고' }).click()
  const report = A.page.getByRole('dialog', { name: '메시지 신고' })
  assert.equal(await report.locator('[name=text]').isChecked(), false)
  await report.locator('select').selectOption('spam')
  await report.getByRole('button', { name: '신고하기' }).click()
  await report.waitFor({ state: 'detached' })
  const submitted = (await json('GET', '/v1/admin/reports', aliceToken)).reports.at(-1)
  assert.equal(submitted.submission.userId, bobId)
  assert.equal(submitted.evidence ?? '', '')
  await B.page.locator('.side .ch', { hasText: 'general' }).click()
  await B.page.locator('.body', { hasText: '말풍선으로 보이나요' }).waitFor()
  assert.equal(await B.page.locator('.timeline-feed.bubbles').count(), 0, "Bob's view is his own")
  const generalId = (await json('POST', '/v1/rpc', aliceToken, { reqId: '947', listConversations: {} })).conversations.conversations.find(c => c.name === 'general')
  assert.equal(generalId.messageStyle, 'BUBBLES')
  // Alice's other device switches back: this tab follows live
  await json('POST', '/v1/rpc', aliceToken, { reqId: '948', setMessageStyle: { conversationId: generalId.id, style: 'LIST' } })
  await A.page.locator('.timeline-feed.bubbles').waitFor({ state: 'detached' })
}
console.log('✓ message style: chat bubbles for me only, synced from my other device')

// ORB-49: quote a message in a reply, and share a link to a message that opens it in place
{
  await A.ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: APP })
  await A.page.locator('.side .ch', { hasText: 'general' }).click()
  const bobsRow = A.page.locator('.msg', { has: A.page.locator('.body', { hasText: '밥이 보낸 메시지' }) }).first()
  await bobsRow.hover()
  await bobsRow.getByRole('button', { name: '인용', exact: true }).click()
  await A.page.locator('.quote-draft', { hasText: '밥 님 메시지 인용: 밥이 보낸 메시지' }).waitFor()
  await A.page.locator('.main .composer textarea').fill('인용 답장입니다')
  await A.page.keyboard.press('Enter')
  const reply = A.page.locator('.msg:not(.pending):not(.failed)', { has: A.page.locator('.body', { hasText: '인용 답장입니다' }) })
  await reply.locator('.quote', { hasText: '밥이 보낸 메시지' }).waitFor()
  assert.equal(await A.page.locator('.quote-draft').count(), 0, 'the quote goes with the message')
  // Bob edits the original: the quote follows the edit
  {
    const tokB = await B.page.evaluate(() => localStorage.getItem('token'))
    const generalId = (await json('POST', '/v1/rpc', tokB, { reqId: '949', listConversations: {} })).conversations.conversations.find(c => c.name === 'general').id
    const original = await bobsRow.getAttribute('data-seq')
    const r = await json('POST', '/v1/rpc', tokB, { reqId: '950', send: { conversationId: generalId, clientMsgId: '9501', plain: { edit: { targetSeq: original, content: { text: '밥이 보낸 메시지 (고침)' } } } } })
    assert.ok(!r.error, JSON.stringify(r.error))
    await reply.locator('.quote', { hasText: '밥이 보낸 메시지 (고침)' }).waitFor()
  }
  const bobsCopy = B.page.locator('.msg', { has: B.page.locator('.body', { hasText: '인용 답장입니다' }) })
  await bobsCopy.locator('.quote', { hasText: '밥' }).filter({ hasText: '밥이 보낸 메시지' }).click()
  await B.page.locator('.msg.flash', { hasText: '밥이 보낸 메시지' }).waitFor()

  const target = A.page.locator('.msg', { has: A.page.locator('.body', { hasText: '말풍선으로 보이나요' }) }).first()
  await target.hover()
  await target.getByRole('button', { name: '링크 복사' }).click()
  await A.page.getByText('링크를 복사했습니다').waitFor()
  const link = await A.page.evaluate(() => navigator.clipboard.readText())
  assert.match(link, /^http:\/\/localhost:\d+\/\?c=\d+&seq=\d+$/, link)
  await A.page.locator('.main .composer textarea').fill(`여기 보세요 ${link}`)
  await A.page.keyboard.press('Enter')
  const pages = B.ctx.pages().length
  await B.page.locator('.body a', { hasText: link }).last().click()
  await B.page.locator('.msg.flash', { hasText: '말풍선으로 보이나요' }).waitFor()
  assert.equal(B.ctx.pages().length, pages, 'a message link opens in place, not in a new tab')
}
console.log('✓ quote and message link: the reply shows and opens the original; a shared link jumps to the message in place')

// E2EE channel: Alice adds Bob from the members panel (MLS Add + Welcome), then removes him (MLS Remove)
await A.page.getByRole('button', { name: '채널 만들기' }).click()
await A.page.getByPlaceholder('새 채널 이름').fill('secret')
await A.page.locator('.channel-form input[name=e2ee]').check()
await A.page.getByPlaceholder('새 채널 이름').press('Enter')
await A.page.locator('.top b', { hasText: '🔒 secret' }).waitFor()
await A.page.locator('.members').getByRole('button', { name: '멤버 추가' }).click()
await A.page.getByLabel('멤버 찾기').fill('밥')
await A.page.locator('.dialog .picker .ch', { hasText: '밥' }).click()
await A.page.getByRole('button', { name: '추가', exact: true }).click()
await A.page.locator('.members .mem', { hasText: '밥' }).waitFor()
await A.page.locator('.main .composer textarea').fill('비밀 채널에 어서 와')
await A.page.keyboard.press('Enter')
await B.page.locator('.side .ch', { hasText: 'secret' }).click()
await B.page.locator('.body', { hasText: '비밀 채널에 어서 와' }).waitFor()
const secretId = (await json('POST', '/v1/rpc', aliceToken, { reqId: '959', listConversations: {} })).conversations.conversations.find(c => c.name === 'secret').id
const commitCount = async () => (await json('POST', '/v1/rpc', aliceToken, { reqId: '958', getHistory: { conversationId: secretId } })).events.events.filter(e => e.mlsCommit).length
const commitsBeforeRemoval = await commitCount()
await A.page.locator('.members .mem', { hasText: '밥' }).hover()
await A.page.getByRole('button', { name: '밥 내보내기' }).click()
await answer(A.page, '내보내기')
await B.page.locator('.side .ch', { hasText: 'secret' }).waitFor({ state: 'detached' })
await A.page.getByText('밥 님을 내보냈습니다').waitFor()
await A.page.locator('.main .composer textarea').fill('밥 없이')
await A.page.keyboard.press('Enter')
await A.page.locator('.msg:not(.pending):not(.failed) .body', { hasText: '밥 없이' }).waitFor()
for (let i = 0; (await commitCount()) <= commitsBeforeRemoval; i++) {
  assert.ok(i < 20, 'a Remove commit after the removal')
  await new Promise(r => setTimeout(r, 300))
}
console.log('✓ e2ee: member added from the panel joins the MLS group and reads; removal commits and sending continues')

// rename and delete through the conversation menu
await A.page.getByLabel('대화 메뉴').click()
await A.page.getByRole('button', { name: '이름 변경' }).click()
await answer(A.page, '바꾸기', '비밀2')
await A.page.locator('.top b', { hasText: '비밀2' }).waitFor()
await A.page.getByLabel('대화 메뉴').click()
await A.page.locator('.menu').getByRole('button', { name: '삭제', exact: true }).click()
await answer(A.page, '삭제')
await A.page.locator('.side .ch', { hasText: '비밀2' }).waitFor({ state: 'detached' })
await A.page.locator('.side .ch', { hasText: 'general' }).click()
await B.page.locator('.side .ch', { hasText: 'general' }).click()
console.log('✓ rename and delete from the conversation menu, through in-app dialogs')

await composerA.fill('지울 스레드 원문')
await composerA.press('Enter')
await act(A.page, '지울 스레드 원문', '스레드에 답글')
await A.page.locator('.thread-panel textarea').fill('남겨 둘 답글')
await A.page.locator('.thread-panel textarea').press('Enter')
await A.page.locator('.thread-panel .body', { hasText: '남겨 둘 답글' }).waitFor()
await A.page.getByRole('button', { name: '스레드 닫기' }).click()
const threadRootSeq = await msgRow(B.page, '지울 스레드 원문').getAttribute('data-seq')
await act(A.page, '지울 스레드 원문', '삭제')
await answer(A.page, '삭제')
const threadTombstone = B.page.locator(`.msg[data-seq="${threadRootSeq}"]`)
await threadTombstone.getByText('삭제된 메시지입니다').waitFor()
await threadTombstone.getByRole('button', { name: /답글 1개/ }).click()
await B.page.locator('.thread-panel .body', { hasText: '남겨 둘 답글' }).waitFor()
await B.page.getByRole('button', { name: '스레드 닫기' }).click()
console.log('✓ a deleted thread root keeps only its placeholder and replies')

await B.page.locator('.main .composer textarea').fill('모더레이션 테스트 메시지')
await B.page.locator('.main .composer textarea').press('Enter')
const toModerate = msgRow(A.page, '모더레이션 테스트 메시지')
await toModerate.hover()
assert.equal(await toModerate.getByRole('button', { name: '모더레이터로 삭제' }).count(), 0)
await json('PUT', `/v1/workspaces/${ws.id}`, aliceToken, { moderatorDeletionEnabled: true })
await act(A.page, '모더레이션 테스트 메시지', '모더레이터로 삭제')
const moderationDialog = A.page.getByRole('dialog', { name: '모더레이터로 삭제' })
assert.ok(await moderationDialog.getByRole('button', { name: '삭제', exact: true }).isDisabled())
await answer(A.page, '삭제', '반복 광고')
await B.page.getByText('모더레이터에 의해 삭제됨 · 반복 광고', { exact: true }).waitFor()
assert.equal(await msgRow(B.page, '모더레이션 테스트 메시지').count(), 0)
await json('PUT', `/v1/workspaces/${ws.id}`, aliceToken, { moderatorDeletionEnabled: false })
console.log('✓ workspace moderation policy, required reason and live placeholder')

const consoleTab = A.ctx.waitForEvent('page')
await A.page.getByRole('button', { name: '관리', exact: true }).click()
const adminPage = await consoleTab
await adminPage.waitForURL(/\/admin\//)
assert.equal(await B.page.getByRole('button', { name: '관리', exact: true }).count(), 0, 'no console link for members')
await adminPage.close()
console.log('✓ admin console link for admins only')

// E2EE devices (docs/e2ee-devices.md): Bob's new device waits, his old device approves it after comparing safety
// numbers, it reads only new messages; signing the device out removes it from the group
const beforeApproval = '이 메시지는 기기 승인 전에 보냈어요'
await A.page.locator('.side .ch', { hasText: '🔒 밥' }).click()
await B.page.locator('.side .ch', { hasText: '🔒 앨리스' }).click()
await A.page.locator('.main .composer textarea').fill(beforeApproval)
await A.page.keyboard.press('Enter')
await B.page.getByText(beforeApproval, { exact: true }).waitFor()
const N = await newUser()
await N.page.goto(APP)
await N.page.getByLabel(/이메일.*핸들/).fill(`bob${run}@ex.com`)
await N.page.getByLabel('비밀번호').fill('password123')
await N.page.getByRole('button', { name: '로그인' }).click()
await N.page.locator('.side .ch', { hasText: '🔒 앨리스' }).click()
await N.page.locator('.e2ee-wait').waitFor({ timeout: 20000 })
assert.ok(await N.page.locator('.main .composer textarea').isDisabled(), 'cannot send before being added')
await N.page.getByRole('button', { name: '내 보안 번호 보기' }).click()
const newDeviceNumber = await N.page.locator('.safety', { hasText: '내 보안 번호' }).locator('.safety-number').textContent()
await N.page.getByText('이전 메시지는 새 기기로 이전되지 않습니다.', { exact: false }).waitFor()
await B.page.locator('.e2ee-banner').click()
const bobRow = B.page.locator('.safety', { hasText: '내 보안 번호' })
await bobRow.locator('.safety-note').waitFor()
assert.equal(await bobRow.locator('.safety-number').textContent(), newDeviceNumber, 'same number on both of bob\'s devices')
await bobRow.getByRole('button', { name: '번호가 같습니다 · 승인' }).click()
await N.page.locator('.side .ch', { hasText: '🔒 앨리스' }).click()
await N.page.locator('.e2ee-wait').waitFor({ state: 'detached', timeout: 20000 })
await A.page.locator('.side .ch', { hasText: '🔒 밥' }).click()
await A.page.locator('.main .composer textarea').fill('새 기기에도 보여요?')
await A.page.keyboard.press('Enter')
await N.page.locator('.body', { hasText: '새 기기에도 보여요?' }).waitFor()
await N.page.getByText('🔒 이 기기에서 읽을 수 없는 암호화 메시지', { exact: true }).first().waitFor()
assert.equal(await N.page.getByText(beforeApproval, { exact: true }).count(), 0, 'approval does not export earlier plaintext')
await B.page.locator('.side .ch', { hasText: '🔒 앨리스' }).click()
await B.page.getByText(beforeApproval, { exact: true }).waitFor()
await N.page.locator('.main .composer textarea').fill('네, 노트북에서 읽어요')
await N.page.keyboard.press('Enter')
await A.page.locator('.body', { hasText: '노트북에서 읽어요' }).waitFor()
console.log('✓ e2ee devices: a new device waits, is approved on another device after matching safety numbers, reads and writes')
await A.page.getByLabel('대화 메뉴').click()
await A.page.getByRole('button', { name: '보안 번호 확인' }).click()
const aliceSeesBob = A.page.locator('.safety').filter({ has: A.page.locator('.safety-head b', { hasText: '밥' }) })
await aliceSeesBob.locator('.safety-number', { hasText: newDeviceNumber }).waitFor()
await aliceSeesBob.locator('.safety-note').waitFor({ state: 'detached' }) // Bob's own device added it: nothing pending
await aliceSeesBob.getByRole('button', { name: '번호가 같습니다' }).click()
await aliceSeesBob.getByText('✅ 확인함').waitFor()
console.log('✓ e2ee devices: Alice sees the same safety number for Bob and marks it verified')
const dm = (await json('POST', '/v1/rpc', aliceToken, { reqId: '970', listConversations: {} })).conversations.conversations.find(c => c.e2ee && c.kind === 'DM')
const commitsBefore = (await json('POST', '/v1/rpc', aliceToken, { reqId: '971', getHistory: { conversationId: dm.id, limit: 200 } })).events.events.filter(e => e.mlsCommit).length
await B.page.getByRole('button', { name: '설정', exact: true }).click()
await B.page.getByRole('tab', { name: '기기' }).click()
await B.page.locator('.chan-row', { hasText: '(이 기기)' }).waitFor()
const laptopRow = B.page.locator('.chan-row').filter({ hasNot: B.page.getByText('(이 기기)') }).last()
await laptopRow.getByRole('button', { name: '로그아웃' }).click()
await answer(B.page, '로그아웃')
await N.page.getByRole('button', { name: '로그인' }).waitFor({ timeout: 20000 }) // the new device was signed out
for (let i = 0; ; i++) {
  const n = (await json('POST', '/v1/rpc', aliceToken, { reqId: String(972 + i), getHistory: { conversationId: dm.id, limit: 200 } })).events.events.filter(e => e.mlsCommit).length
  if (n > commitsBefore) break
  assert.ok(i < 30, 'a Remove commit for the signed-out device')
  await new Promise(r => setTimeout(r, 300))
}
await N.ctx.close()
await A.page.locator('.side .ch', { hasText: 'general' }).click()
await B.page.locator('.side .ch', { hasText: 'general' }).click()
console.log('✓ e2ee devices: signing a device out commits its removal from the group')

// unread badge: Alice leaves the channel view by switching workspace context is not possible (one ws);
// instead Bob's page goes to background (no focus) so Alice's message stays unread there
compose('stop orbits')
await B.page.locator('.conn').waitFor({ timeout: 45000 }) // the dev proxy may hold the socket; the heartbeat notices
await B.page.locator('.main .composer textarea').fill('오프라인에서 보냄')
await B.page.keyboard.press('Enter')
await B.page.getByText('전송 중…').waitFor()
compose('start orbits')
await A.page.locator('.body', { hasText: '오프라인에서 보냄' }).waitFor({ timeout: 40000 })
await B.page.getByText('전송 중…').waitFor({ state: 'detached' })
console.log('✓ outbox: send while server down, delivered after reconnect')

// reload: cached render + catch-up
await A.page.reload()
await A.page.locator('.ch', { hasText: 'general' }).click()
await A.page.locator('.body', { hasText: '오프라인에서 보냄' }).waitFor()
const count = await A.page.locator('.body', { hasText: '반가워요' }).count()
assert.equal(count, 1, 'no duplicate after reload')
console.log('✓ reload keeps a single copy of each message')

// screenshots, dark and light
await A.page.locator('.feed').evaluate(el => { el.scrollTop = el.scrollHeight })
await A.page.screenshot({ path: `${shots}/orbits-dark.png` })
await A.page.getByRole('button', { name: /라이트/ }).click()
await A.page.screenshot({ path: `${shots}/orbits-light.png` })
await B.page.screenshot({ path: `${shots}/orbits-bob.png` })

// many messages -> scrollback paging
for (let i = 0; i < 70; i++) {
  await new Promise(r => setTimeout(r, 120)) // 10 writes/s limit
  const r = await json('POST', '/v1/rpc', aliceToken, { reqId: String(10 + i), send: { conversationId: general.id, clientMsgId: String(1000 + i), plain: { message: { content: { text: `bulk ${i}` } } } } })
  assert.ok(!r.error, JSON.stringify(r.error))
}
await B.page.locator('.body', { hasText: 'bulk 69' }).waitFor()
await B.page.reload()
await B.page.locator('.ch', { hasText: 'general' }).click()
await B.page.locator('.body', { hasText: 'bulk 69' }).waitFor()
for (let i = 0; i < 10 && (await B.page.getByText('대화의 시작입니다').count()) === 0; i++) {
  await B.page.locator('.feed').evaluate(el => { el.scrollTop = 0 })
  await B.page.waitForTimeout(400)
}
await B.page.getByText('대화의 시작입니다').waitFor()
await B.page.locator('.body', { hasText: '안녕하세요' }).waitFor()
console.log('✓ scrollback paging to the start')

// search (server index) and jumping to old messages; E2EE hits come from this device's decrypted history
await B.page.locator('.side .ch', { hasText: '🔒 앨리스' }).click() // hold the E2EE timeline in memory
await B.page.locator('.body', { hasText: '새로고침 후에도' }).waitFor()
await B.page.keyboard.press('Control+k')
await B.page.getByLabel('메시지 검색').fill('수정됨')
await B.page.locator('.hit', { hasText: '안녕하세요' }).locator('mark', { hasText: '수정됨' }).waitFor()
await B.page.locator('.hit', { hasText: '안녕하세요' }).click()
await B.page.locator('.msg.flash', { hasText: '(수정됨)' }).waitFor()
await B.page.locator('.top b', { hasText: '# general' }).waitFor()
if (await B.page.locator('.jump-bar').count()) {
  await B.page.getByRole('button', { name: '최신 메시지로 ↓' }).click()
  await B.page.locator('.body', { hasText: 'bulk 69' }).waitFor()
}
await B.page.getByRole('button', { name: '검색', exact: true }).click()
await B.page.getByLabel('메시지 검색').fill('스레드 답글')
await B.page.locator('.hit', { hasText: '스레드 답글입니다' }).click()
await B.page.locator('.thread-panel .body', { hasText: '스레드 답글입니다' }).waitFor()
await B.page.getByRole('button', { name: '스레드 닫기' }).click()
await B.page.getByRole('button', { name: '검색', exact: true }).click()
await B.page.getByLabel('메시지 검색').fill('비밀 메시지')
await B.page.locator('.hit', { hasText: '🔒' }).click()
await B.page.locator('.msg.flash', { hasText: '비밀 메시지' }).waitFor()
await B.page.locator('.side .ch', { hasText: 'general' }).click()
console.log('✓ search: server hits jump to old messages, thread replies open their thread, E2EE hits found locally')

// ORB-44: reading only a thread drops its mention from the badge; the channel's own unread messages stay
{
  const tokB = await B.page.evaluate(() => localStorage.getItem('token'))
  const bobId = (await json('GET', '/v1/me', tokB)).user.id
  const teamId = (await json('POST', '/v1/rpc', aliceToken, { reqId: '940', listConversations: {} })).conversations.conversations.find(c => c.name === 'launch-team').id
  const post = async (i, message) => {
    await new Promise(r => setTimeout(r, 120)) // 10 writes/s limit
    const r = await json('POST', '/v1/rpc', aliceToken, { reqId: String(2000 + i), send: { conversationId: teamId, clientMsgId: String(3000 + i), plain: { message } } })
    assert.ok(!r.error, JSON.stringify(r.error))
    return r.sendResult.seq
  }
  const root = await post(0, { content: { text: '스레드 루트 ORB-44' } })
  await post(1, { threadRootSeq: root, content: { text: '@밥 스레드에서만 확인해 주세요', mentions: [{ userId: bobId, offset: 0, length: 4 }] } })
  for (let i = 0; i < 40; i++) await post(2 + i, { content: { text: `random filler ${i}` } })
  const team = async () => (await json('POST', '/v1/rpc', tokB, { reqId: '941', listConversations: {} })).conversations.conversations.find(c => c.id === teamId)
  assert.ok((await team()).mentionCount >= 1)
  await B.page.getByRole('button', { name: '검색', exact: true }).click()
  await B.page.getByLabel('메시지 검색').fill('스레드에서만')
  await B.page.locator('.hit', { hasText: '스레드에서만' }).click()
  await B.page.locator('.thread-panel .body', { hasText: '스레드에서만' }).waitFor()
  let r = await team()
  for (let i = 0; i < 25 && r.mentionCount; i++, await new Promise(res => setTimeout(res, 200))) r = await team()
  assert.equal(r.mentionCount ?? 0, 0, 'the thread mention left mention_count')
  assert.ok(r.unreadCount > 0, 'the channel itself stays unread')
  await B.page.getByRole('button', { name: '스레드 닫기' }).click()
  await B.page.locator('.side .ch', { hasText: 'general' }).click()
}
console.log('✓ thread read: mention gone, channel still unread')

// a fresh device holds only the newest page: an old hit loads a window around it (around_seq), with a way back
const D = await newUser()
await D.page.goto(APP)
await D.page.getByLabel(/이메일.*핸들/).fill(`bob${run}@ex.com`)
await D.page.getByLabel('비밀번호').fill('password123')
await D.page.getByRole('button', { name: '로그인' }).click()
await D.page.locator('.side .ch', { hasText: 'general' }).waitFor()
await D.page.keyboard.press('Control+k')
await D.page.getByLabel('메시지 검색').fill('반가워요')
await D.page.locator('.hit', { hasText: '반가워요' }).first().click()
await D.page.locator('.msg.flash', { hasText: '반가워요' }).waitFor()
await D.page.locator('.jump-bar').waitFor()
assert.equal(await D.page.locator('.body', { hasText: 'bulk 69' }).count(), 0, 'window, not the live timeline')
await D.page.getByRole('button', { name: '최신 메시지로 ↓' }).click()
await D.page.locator('.body', { hasText: 'bulk 69' }).waitFor()
await D.ctx.close()
console.log('✓ search: a hit outside the held history opens a window around it, and returns to the newest')


// ---------------- phase 4: service worker, offline start, push, deep links, settings
// deep link: /?c=<id> opens that conversation (also what a notification click does)
await B.page.goto(`${APP}/?c=${general.id}`)
await B.page.locator('.top b', { hasText: '# general' }).waitFor()
assert.ok(!B.page.url().includes('?c='), 'deep link consumed')
console.log('✓ deep link opens the conversation')

// offline start: the server is down, the app still opens with cached data
compose('stop orbits')
// stopping a container changes the host's network; Chrome aborts loads in flight (ERR_NETWORK_CHANGED): let it settle
await new Promise(r => setTimeout(r, 2000))
await B.page.reload()
await B.page.locator('.conn').waitFor()
await B.page.locator('.side .ch', { hasText: 'general' }).click()
await B.page.locator('.body', { hasText: '반가워요' }).first().waitFor()
await B.page.locator('.side .ch', { hasText: '앨리스' }).first().waitFor() // names from the cached members
compose('start orbits')
await B.page.locator('.conn').waitFor({ state: 'detached', timeout: 60000 })
console.log('✓ starts offline from the cache, reconnects when the server is back')

// settings: account-level and per-conversation
await B.page.getByRole('button', { name: '설정', exact: true }).click()
await B.page.getByRole('tab', { name: '알림' }).click()
await B.page.getByText('알림에 메시지 내용 숨기기').click()
await B.page.waitForTimeout(300)
const bobToken = await B.page.evaluate(() => localStorage.getItem('token'))
assert.equal((await json('GET', '/v1/notification-settings', bobToken)).hidePreviews, true)
await B.page.locator('.side .ch', { hasText: 'general' }).click()
await B.page.getByLabel('대화 알림').selectOption({ label: '🔕 끄기' })
await B.page.waitForTimeout(300)
assert.equal((await json('GET', '/v1/notification-settings', bobToken)).conversations[general.id], 'NOTHING')
console.log('✓ notification settings saved on the server')

// push registration: permission, subscription, PUT /v1/devices/current/push
await B.ctx.grantPermissions(['notifications'], { origin: APP })
// headless Chrome has no push service: stub the browser's subscribe() with a real P-256 key and auth secret
await B.page.addInitScript(() => {
  let permission = 'default'
  Object.defineProperty(Notification, 'permission', { get: () => permission })
  Notification.requestPermission = async () => {
    if (!navigator.userActivation.isActive) throw new Error('Notification prompt requires a user gesture')
    permission = 'granted'
    return permission
  }
  let sub = null
  PushManager.prototype.getSubscription = async () => sub
  PushManager.prototype.subscribe = async function (options) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
    const p256dh = await crypto.subtle.exportKey('raw', kp.publicKey)
    const auth = crypto.getRandomValues(new Uint8Array(16)).buffer
    sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/e2e-not-a-real-token', options, getKey: n => (n === 'p256dh' ? p256dh : auth), unsubscribe: async () => { sub = null; return true } }
    return sub
  }
})
let promptBeforeKeyFetch = false
await B.page.route('**/v1/push/vapid-public-key', async route => {
  promptBeforeKeyFetch = await B.page.evaluate(() => Notification.permission === 'granted')
  await route.continue()
}, { times: 1 })
await B.page.route('**/v1/devices/current/push', route => route.fulfill({ status: 503 }), { times: 1 })
await B.page.reload()
await B.page.getByRole('button', { name: '설정', exact: true }).click()
await B.page.getByRole('tab', { name: '알림' }).click()
const enable = B.page.getByRole('button', { name: '이 기기에서 알림 켜기' })
await enable.click()
await enable.waitFor()
assert.ok(promptBeforeKeyFetch, 'permission prompt ran before fetching the server key')
assert.equal(await B.page.getByText('이 기기에서 알림을 받습니다').count(), 0, 'failed registration does not claim success')
await enable.click()
await B.page.getByText('이 기기에서 알림을 받습니다').waitFor({ timeout: 15000 })
let devices
for (let i = 0; i < 30; i++) {
  devices = await json('GET', '/v1/devices', bobToken)
  if (devices.devices.find(d => d.current)?.pushChannel) break
  await new Promise(r => setTimeout(r, 500))
}
if (!devices.devices.find(d => d.current)?.pushChannel) console.log('debug:', await B.page.evaluate(async () => [Notification.permission, String(PushManager.prototype.subscribe).slice(0, 40), await navigator.serviceWorker.ready.then(r => r.pushManager.getSubscription()).then(s => s && s.endpoint)]), errors.slice(-5), 'toast:', await B.page.locator('.toast').textContent().catch(() => 'none'), JSON.stringify(devices))
assert.equal(devices.devices.find(d => d.current).pushChannel, 'WEB_PUSH')
console.log('✓ web push: permission before network, failed registration does not look active, and retry succeeds')

// push handler in the service worker: shows when no window is focused, READ clears it
const sw = B.ctx.serviceWorkers()[0] ?? await B.ctx.waitForEvent('serviceworker')
const pushPayload = { kind: 'MESSAGE', conversationId: general.id, seq: '999', title: '앨리스 in #general', body: '푸시 테스트', collapseKey: `c:${general.id}`, badge: 3 }
await B.page.goto('about:blank')
await deliverPush(B.ctx, B.page, pushPayload)
const notes = () => sw.evaluate(() => self.registration.getNotifications().then(ns => ns.map(n => [n.title, n.body, n.tag])))
for (let i = 0; i < 25 && !(await notes()).length; i++) await new Promise(r => setTimeout(r, 200))
assert.deepEqual(await notes(), [['앨리스 in #general', '푸시 테스트', `c:${general.id}`]])
await deliverPush(B.ctx, B.page, { kind: 'READ', conversationId: general.id, collapseKey: `c:${general.id}`, badge: 0 })
for (let i = 0; i < 25 && (await notes()).length; i++) await new Promise(r => setTimeout(r, 200))
assert.equal((await notes()).length, 0)
await B.page.goto(APP)
await B.page.locator('.side .ch', { hasText: 'general' }).waitFor()
console.log('✓ service worker shows pushes and clears them on READ')

await B.page.getByRole('button', { name: '설정', exact: true }).click()
const onboarding = await B.ctx.newPage()
await onboarding.goto(`${APP}/onboarding/workspace/`)
await sw.evaluate(async data => {
  // A synthetic click has no OS user activation; only stub the privileged focus operation.
  const focus = WindowClient.prototype.focus
  WindowClient.prototype.focus = async function () { return this }
  try {
    let done
    self.dispatchEvent(Object.assign(new Event('notificationclick'), {
      notification: { data, close() {} }, waitUntil(promise) { done = promise },
    }))
    await done
  } finally { WindowClient.prototype.focus = focus }
}, { conversationId: general.id })
await B.page.locator('.top b', { hasText: '# general' }).waitFor()
assert.ok(onboarding.url().includes('/onboarding/workspace/'))
await onboarding.close()
console.log('✓ notification click targets the already running chat, not the most recent server page')

// production build: the service worker serves the app shell when the web server itself is gone
execSync('npx vite build', { stdio: 'ignore' })
const preview = spawn('npx', ['vite', 'preview', '--port', '4173', '--strictPort'], { stdio: 'ignore', detached: true })
const PREVIEW = 'http://localhost:4173'
for (let i = 0; i < 50; i++) { try { if ((await fetch(PREVIEW)).ok) break } catch {} await new Promise(r => setTimeout(r, 200)) }
const C = await newUser()
await C.page.goto(PREVIEW)
await C.page.getByLabel(/이메일.*핸들/).fill(`bob${run}@ex.com`)
await C.page.getByLabel('비밀번호').fill('password123')
await C.page.getByRole('button', { name: '로그인' }).click()
await C.page.locator('.side .ch', { hasText: 'general' }).click()
await C.page.locator('.body', { hasText: 'bulk 69' }).waitFor()
await C.page.waitForFunction(() => navigator.serviceWorker.controller !== null || navigator.serviceWorker.ready.then(() => true))
await C.page.reload() // now controlled by the worker
await C.page.waitForFunction(() => !!navigator.serviceWorker.controller)
process.kill(-preview.pid)
await new Promise(r => setTimeout(r, 500))
await C.page.reload()
await C.page.locator('.side .ch', { hasText: 'general' }).click()
await C.page.locator('.body', { hasText: 'bulk 69' }).waitFor()
await C.ctx.close()
console.log('✓ production build opens offline from the service worker cache')



// a phone: one pane at a time, back to the list, thread and members as overlays, tap for message actions
const M = await browser.newContext({ ...deviceProfiles['iPhone 13'], colorScheme: 'dark', locale: 'ko-KR' })
const mp = await M.newPage()
// Exercise the inline fallback on servers without hosted signup.
await mp.route('**/v1/auth/web-signup', route => route.fulfill({ status: 404 }))
await mp.goto(APP)
const assertViewportLocked = async (page, name) => {
  const info = await page.evaluate(() => {
    const root = document.getElementById('root').getBoundingClientRect()
    const viewport = window.visualViewport
    const scroller = document.scrollingElement
    window.scrollTo(500, 500)
    return { x: scrollX, y: scrollY, overflowX: scroller.scrollWidth - scroller.clientWidth, overflowY: scroller.scrollHeight - scroller.clientHeight,
      width: root.width, height: root.height, visibleWidth: viewport.width, visibleHeight: viewport.height }
  })
  assert.ok(info.x === 0 && info.y === 0 && info.overflowX <= 0 && info.overflowY <= 0, `${name}: ${JSON.stringify(info)}`)
  assert.ok(Math.abs(info.width - info.visibleWidth) <= 1 && Math.abs(info.height - info.visibleHeight) <= 1, `${name} fits the viewport`)
}
await assertViewportLocked(A.page, 'desktop timeline')
const phoneSize = mp.viewportSize()
await mp.setViewportSize({ width: 320, height: 300 })
await mp.getByRole('button', { name: /계정이 없/ }).click()
await mp.getByRole('button', { name: '가입하기' }).scrollIntoViewIfNeeded()
assert.ok(await mp.locator('.card').evaluate(card => card.scrollTop > 0), 'only the sign-up card scrolls')
await assertViewportLocked(mp, 'short sign-up viewport')
await mp.getByRole('button', { name: /이미 계정이/ }).click()
await mp.setViewportSize(phoneSize)
await mp.getByLabel('핸들').fill(`alice${run}`)
await mp.getByLabel('비밀번호').fill('password123')
await mp.getByRole('button', { name: '로그인' }).click()
await mp.locator('.side .ch', { hasText: 'general' }).waitFor()
assert.equal(await mp.locator('.main').isVisible(), false, 'list only')
await mp.locator('.side .ch', { hasText: 'general' }).tap()
await mp.locator('.body', { hasText: 'bulk 69' }).waitFor()
assert.equal(await mp.locator('.side').isVisible(), false, 'conversation only')
await assertViewportLocked(mp, 'phone timeline')
const phoneFeed = mp.locator('.timeline-feed')
assert.ok(await phoneFeed.evaluate(feed => {
  const original = feed.scrollTop
  feed.scrollTop = 0
  return original > 0 && feed.scrollTop === 0
}), 'timeline keeps its own scrollbar')
await phoneFeed.evaluate(feed => { feed.scrollTop = feed.scrollHeight })
await mp.evaluate(() => {
  Object.defineProperty(visualViewport, 'height', { configurable: true, value: 320 })
  visualViewport.dispatchEvent(new Event('resize'))
})
await assertViewportLocked(mp, 'phone viewport reduced by virtual keyboard')
const composer = mp.locator('.main .composer')
await composer.locator('textarea').fill(Array.from({ length: 8 }, () => 'draft').join('\n'))
assert.ok(await composer.evaluate(box => box.getBoundingClientRect().bottom <= visualViewport.height), 'multiline composer stays above the keyboard')
await composer.locator('textarea').clear()
await mp.evaluate(() => { delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize')) })
await mp.locator('.msg', { hasText: 'bulk 69' }).tap()
await mp.locator('.msg.tapped').getByRole('button', { name: '스레드에 답글' }).tap()
await mp.locator('.thread-panel').waitFor()
await assertViewportLocked(mp, 'phone thread')
await mp.setViewportSize({ width: 820, height: 390 })
await assertViewportLocked(mp, 'landscape thread')
await mp.setViewportSize(phoneSize)
await mp.getByRole('button', { name: '스레드 닫기' }).tap()
await mp.getByRole('button', { name: /멤버 \d+명/ }).tap()
await mp.locator('.members .mem', { hasText: '앨리스' }).waitFor()
await assertViewportLocked(mp, 'phone members')
await mp.getByRole('button', { name: '멤버 닫기' }).tap()
await mp.getByRole('button', { name: '목록으로' }).tap()
await mp.locator('.side .ch', { hasText: 'general' }).waitFor()
await mp.screenshot({ path: `${shots}/orbits-mobile.png` })
await M.close()
console.log('✓ phone and landscape layout: only inner panels scroll, including with a reduced visual viewport')

// profile, devices and password (settings tabs)
await B.page.getByRole('button', { name: '설정', exact: true }).click()
await B.page.getByLabel('이 워크스페이스에서 쓰는 이름').fill('밥 (개발)')
await B.page.getByLabel('직함').fill('백엔드')
await B.page.getByRole('button', { name: '저장' }).click()
await B.page.locator('.profile-row').getByRole('button', { name: '사진 바꾸기' }).waitFor()
await B.page.getByLabel('프로필 사진').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: png })
await B.page.locator('.profile-row .av img').waitFor()
await A.page.locator('.side .ch', { hasText: 'general' }).click()
await A.page.locator('.members .mem', { hasText: '밥 (개발)' }).locator('small', { hasText: '백엔드' }).waitFor()
await A.page.locator('.members .mem', { hasText: '밥 (개발)' }).locator('.av img').waitFor()
console.log('✓ profile: workspace name, title and avatar show for others live')
await A.page.getByRole('button', { name: '채널 만들기' }).click()
await channelDialog.getByRole('button', { name: '멤버 추가' }).click()
await A.page.getByLabel('멤버 찾기').fill('밥')
await A.page.locator('.picker .ch', { hasText: '밥 (개발)' }).click()
await A.page.locator('.chip .av img').waitFor()
await A.page.locator('.picker-actions').getByRole('button', { name: '저장' }).click()
await channelDialog.locator('.chip .av img').waitFor()
await channelDialog.locator('.chip').click()
await channelDialog.locator('.chip').waitFor({ state: 'detached' })
await channelDialog.getByRole('button', { name: '취소' }).click()
console.log('✓ selected member keeps the workspace photo after saving and can be removed')
await B.page.getByRole('tab', { name: '기기' }).click()
await B.page.locator('.chan-row', { hasText: '(이 기기)' }).waitFor()
const others = B.page.locator('.chan-row', { hasNot: B.page.getByText('(이 기기)') })
const before = await others.count()
assert.ok(before >= 1, 'other devices of bob (search and SW tests)')
await others.first().getByRole('button', { name: '로그아웃' }).click()
await answer(B.page, '로그아웃')
await B.page.waitForFunction(n => document.querySelectorAll('.chan-row').length === n, before) // one fewer incl. this one
console.log('✓ devices: list and remote sign-out')
await B.page.getByRole('tab', { name: '계정' }).click()
await B.page.getByLabel('현재 비밀번호').fill('password123')
await B.page.getByLabel('새 비밀번호', { exact: true }).fill('password456')
await B.page.getByLabel('새 비밀번호 확인').fill('password456')
await B.page.getByRole('button', { name: '바꾸기' }).click()
await B.page.getByText('비밀번호를 바꿨습니다').waitFor()
assert.equal((await fetch(API + '/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle: `bob${run}@ex.com`, password: 'password456' }) })).status, 200)
console.log('✓ account: password change')


// languages: the account language drives the UI (and mail/pushes on the server); the sign-up sent the browser's
assert.equal((await json('GET', '/v1/me', aliceToken)).locale, 'ko')
await A.page.getByRole('button', { name: '설정', exact: true }).click()
await A.page.getByRole('tab', { name: '계정' }).click()
await A.page.getByLabel('언어').selectOption('en')
await A.page.getByRole('tab', { name: 'Notifications' }).waitFor()
await A.page.getByRole('heading', { name: 'Change password' }).waitFor()
assert.equal((await json('GET', '/v1/me', aliceToken)).locale, 'en')
await A.page.getByLabel('Language').selectOption('de')
await A.page.getByRole('tab', { name: 'Benachrichtigungen' }).waitFor()
await A.page.locator('.side .ch', { hasText: 'general' }).click()
await A.page.getByLabel('Unterhaltungsmenü').waitFor()
await A.page.reload() // stays German: it is the account's language
await A.page.locator('.side .ch', { hasText: 'general' }).waitFor()
await A.page.locator('.side').getByText(/^Kanäle$/i).waitFor()
await A.page.getByRole('button', { name: 'Einstellungen' }).click()
await A.page.getByRole('tab', { name: 'Konto' }).click()
await A.page.getByLabel('Sprache').selectOption('ko')
await A.page.getByRole('tab', { name: '알림' }).waitFor()
console.log('✓ languages: switching follows the account language, survives a reload, back to Korean')

await A.page.route('**/v1/pwa/version', route => route.fulfill({ contentType: 'text/plain', body: pkg.version }))
await A.page.getByRole('tab', { name: '버전', exact: true }).click()
await A.page.locator('.versions dd').last().getByText(pkg.version).waitFor()
assert.deepEqual(await A.page.locator('.versions dd').allTextContents(), [pkg.version, pkg.version])
assert.equal(await A.page.locator('.version-panel .send').count(), 0)
console.log('✓ web version tab: current and announced version match, no desktop row or reload prompt')

// logout wipes the session
await B.page.getByRole('button', { name: '로그아웃' }).click()
await B.page.getByRole('button', { name: '로그인' }).waitFor()
assert.equal(await B.page.evaluate(() => localStorage.getItem('token')), null)
console.log('✓ logout')
// Restore private policy before the desktop suite creates its workspace without SMTP.
await json('PUT', '/v1/admin/server-policy', aliceToken, { publicServer: false })

console.log(errors.length ? `console errors:\n${errors.join('\n')}` : 'no console errors')
await browser.close()
