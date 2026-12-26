// Run against a fresh local Vite + server + Mailpit stack (ports 28557, 28080 and 28558).
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { chromium } from 'playwright-core'

const app = 'http://127.0.0.1:28557', mail = 'http://127.0.0.1:28558/api/v1'
const password = randomBytes(20).toString('hex'), email = 'creator@example.invalid'
const json = { 'Content-Type': 'application/json', Accept: 'application/json' }
const bootstrap = await fetch(app + '/v1/auth/signup', { method: 'POST', headers: json, body: JSON.stringify({ handle: 'bootstrap', displayName: 'Admin', email: 'admin@example.invalid', password }) })
assert.equal(bootstrap.status, 200, 'use a fresh local database')
const { token } = await bootstrap.json()
assert.equal((await fetch(app + '/v1/admin/server-policy', { method: 'PUT', headers: { ...json, Authorization: 'Bearer ' + token }, body: JSON.stringify({ publicServer: true }) })).status, 200)
async function latestCode(address, page) {
  for (let i = 0; i < 50; i++) {
    const list = await (await fetch(mail + '/messages')).json()
    const m = list.messages.find(m => m.To.some(t => t.Address === address) && /code/i.test(m.Subject))
    if (m) { const body = await (await fetch(mail + '/message/' + m.ID)).json(); await page.getByLabel('Email verification code').fill(body.Text.match(/\b\d{6}\b/)[0]); return }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  assert.fail('verification mail did not arrive')
}
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome' })
try {
  const page = await browser.newPage(); page.setDefaultTimeout(12000)
  await page.goto(app + '/?signup=1&createWorkspace=1&lang=en')
  await page.waitForURL('**/onboarding/workspace/signup.html?**')
  await page.getByLabel('Display name').fill('Creator'); await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Password').fill(password); await page.getByRole('button', { name: 'Sign up' }).click()
  const code = page.getByLabel('Email verification code'); await code.waitFor()
  assert.equal(await page.locator('#onboarding').isVisible(), false)
  await latestCode(email, page); await page.getByRole('button', { name: 'Verify and continue' }).click()
  await page.getByLabel('Workspace name', { exact: true }).fill('Verified team')
  await page.getByRole('button', { name: 'Continue' }).click(); await page.getByRole('button', { name: 'Continue' }).click()
  await page.getByRole('button', { name: 'Create workspace' }).click()
  await page.waitForFunction(() => new URLSearchParams(location.search).has('workspace') || document.body.textContent.includes('Verified team') && !document.querySelector('#onboarding'))
  const created = await page.evaluate(async () => (await fetch('/v1/workspaces', { headers: { Accept: 'application/json', Authorization: 'Bearer ' + localStorage.getItem('token') } })).json())
  assert.deepEqual(created.workspaces.map(w => w.name), ['Verified team'])
  const mobile = await browser.newPage(), mobileEmail = 'native@example.invalid'
  await mobile.goto(app + '/onboarding/workspace/signup.html?native=1&lang=en')
  await mobile.getByLabel('Display name').fill('Native'); await mobile.getByLabel('Email', {exact:true}).fill(mobileEmail)
  await mobile.getByLabel('Password').fill(password); await mobile.getByRole('button',{name:'Sign up'}).click()
  await mobile.getByText(/Return to the app/).waitFor(); assert.equal(await mobile.evaluate(() => localStorage.getItem('token')), null)
  const login = await fetch(app+'/v1/auth/login',{method:'POST',headers:json,body:JSON.stringify({handle:mobileEmail,password})}); assert.equal(login.status,200)
  const session = (await login.json()).token
  const g = await fetch(app+'/v1/workspace-onboarding/grant',{method:'POST',headers:{...json,Authorization:'Bearer '+session},body:'{}'}); assert.equal(g.status,200)
  await mobile.goto(app+'/onboarding/workspace/?embedded=1&lang=en#'+await g.json()); await mobile.getByLabel('Email verification code').waitFor(); assert.equal(new URL(mobile.url()).hash,'')
  await latestCode(mobileEmail,mobile); await mobile.getByRole('button',{name:'Verify and continue'}).click(); await mobile.getByLabel('Workspace name',{exact:true}).fill('Native team')
  await mobile.getByRole('button',{name:'Continue'}).click(); await mobile.getByRole('button',{name:'Continue'}).click(); await mobile.getByRole('button',{name:'Create workspace'}).click(); await mobile.waitForURL(/\/onboarding\/workspace\/\?created=\d+$/)
  console.log('Hosted signup, SMTP verification and explicit workspace creation passed in PWA and embedded modes')
} finally { await browser.close() }
