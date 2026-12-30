import { useEffect, useState } from 'react'
import { version } from '../../package.json'
import { t } from '../i18n'
import { isNewerVersion } from '../lib/version'
import { platform } from '../platform'

export function PwaUpdate() {
  const [latest, setLatest] = useState<{ version: string; notes: string } | null>(null)
  const [dismissed, dismiss] = useState('')
  useEffect(() => {
    if (window.spacePlatform) return // Only the browser and Electron load this server's web bundle.
    let pending: AbortController | undefined
    async function check() {
      if (pending || document.hidden) return
      const request = pending = new AbortController()
      const timeout = window.setTimeout(() => request.abort(), 10_000)
      try {
        const response = await fetch('/v1/pwa/version', { headers: { accept: 'application/json' }, cache: 'no-store', signal: request.signal })
        if (!response.ok) return // older servers have no version endpoint
        const announcement = response.headers.get('content-type')?.startsWith('application/json')
          ? await response.json()
          : { version: (await response.text()).trim() } // version-only servers
        if (!request.signal.aborted) setLatest(typeof announcement?.version === 'string' && isNewerVersion(announcement.version, version)
          ? { version: announcement.version, notes: typeof announcement.notes === 'string' ? announcement.notes.slice(0, 500) : '' }
          : null)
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
  if (!latest || latest.version === dismissed) return null
  return <div className="toast pwa-update">
    <div role="status">
      <span>{t('Version {version} is available.', { version: latest.version })}</span>
      {latest.notes && <p className="pwa-update-notes">{latest.notes}</p>}
    </div>
    <button type="button" onClick={() => location.reload()}>{t('Reload to update')}</button>
    <button type="button" onClick={() => dismiss(latest.version)}>{t('Later')}</button>
  </div>
}
