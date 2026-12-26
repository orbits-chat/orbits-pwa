import assert from 'node:assert/strict'
import pkg from '../package.json' with { type: 'json' }

export async function checkPwaUpdate(browser, app) {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 375, height: 667 } })
  try {
    const page = await context.newPage()
    const [major, minor, patch] = pkg.version.split('.').map(Number)
    const next = `${major}.${minor}.${patch + 1}`
    const newer = `${major}.${minor}.${patch + 2}`
    let latest = next
    await page.route('**/v1/pwa/version', route => route.fulfill(latest
      ? { status: 200, contentType: 'text/plain', body: latest, headers: { 'cache-control': 'no-store' } }
      : { status: 204, headers: { 'cache-control': 'no-store' } }))

    await page.goto(app)
    const banner = page.locator('.pwa-update')
    await banner.getByRole('status').getByText(`Version ${next} is available.`).waitFor()
    assert.ok(await banner.evaluate(el => el.scrollWidth <= el.clientWidth), 'update notice fits mobile')
    await banner.getByRole('button', { name: 'Later', exact: true }).click()
    await banner.waitFor({ state: 'hidden' })

    latest = newer
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await banner.getByRole('status').getByText(`Version ${newer} is available.`).waitFor()

    latest = ''
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/v1/pwa/version') && response.status() === 204),
      page.waitForEvent('framenavigated', frame => frame === page.mainFrame()),
      banner.getByRole('button', { name: 'Reload to update' }).click(),
    ])
    await banner.waitFor({ state: 'hidden' })
    console.log('✓ PWA update: newer release notice before sign-in, dismiss, reconnect and reload')
  } finally {
    await context.close()
  }
}
