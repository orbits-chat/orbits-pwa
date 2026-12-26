import { useEffect, useState } from 'react'
import { version } from '../../package.json'
import { t } from '../i18n'
import { isNewerVersion } from '../lib/version'
import { platform } from '../platform'
import { webPlatform } from '../platform/web'

export function PwaUpdate() {
  const [latest, setLatest] = useState('')
  const [dismissed, dismiss] = useState('')
  useEffect(() => {
    if (platform !== webPlatform) return
    let pending: AbortController | undefined
    async function check() {
      if (pending || document.hidden) return
      const request = pending = new AbortController()
      const timeout = window.setTimeout(() => request.abort(), 10_000)
      try {
        const response = await fetch('/v1/pwa/version', { cache: 'no-store', signal: request.signal })
        if (!response.ok) return // older servers have no version endpoint
        const candidate = response.status === 204 ? '' : (await response.text()).trim()
        if (!request.signal.aborted) setLatest(isNewerVersion(candidate, version) ? candidate : '')
      } catch { /* skip this check when offline */ }
      finally {
        window.clearTimeout(timeout)
        pending = undefined
      }
    }
    void check()
    const interval = window.setInterval(check, 5 * 60_000)
    const offActive = platform.onActiveChange(active => { if (active) void check() })
    const offOnline = platform.onOnline(check)
    return () => { window.clearInterval(interval); offActive(); offOnline(); pending?.abort() }
  }, [])
  if (!latest || latest === dismissed) return null
  return <div className="toast pwa-update">
    <span role="status">{t('Version {version} is available.', { version: latest })}</span>
    <button type="button" onClick={() => location.reload()}>{t('Reload to update')}</button>
    <button type="button" onClick={() => dismiss(latest)}>{t('Later')}</button>
  </div>
}
