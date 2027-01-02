import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { version } from '../../package.json'
import { t } from '../i18n'
import { isNewerVersion, stableVersion } from '../lib/version'
import { platform } from '../platform'

async function webRelease(signal: AbortSignal) {
  const response = await fetch('/v1/pwa/version', { headers: { accept: 'application/json' }, cache: 'no-store', signal })
  if (response.status === 204) return null
  if (!response.ok) throw new Error(`Version check: ${response.status}`)
  const announcement = response.headers.get('content-type')?.startsWith('application/json')
    ? await response.json()
    : { version: (await response.text()).trim() }
  if (typeof announcement?.version !== 'string' || !stableVersion.test(announcement.version)) return null
  return { version: announcement.version as string, notes: typeof announcement.notes === 'string' ? announcement.notes.slice(0, 500) : '' }
}

const Update = createContext<{ version: string; notes: string; dismiss(): void } | null>(null)

/** Checks from the app root, so switching language, workspace or account keeps the result and the dismissal. */
export function PwaUpdateProvider({ children }: { children: ReactNode }) {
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
        const release = await webRelease(request.signal)
        if (!request.signal.aborted) setLatest(release && isNewerVersion(release.version, version) ? release : null)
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
  return <Update value={latest && latest.version !== dismissed ? { ...latest, dismiss: () => dismiss(latest.version) } : null}>{children}</Update>
}

/** At the bottom of the sidebar; `floating` is for screens without one. */
export function PwaUpdate({ floating }: { floating?: boolean }) {
  const latest = useContext(Update)
  if (!latest) return null
  return <div className={floating ? 'toast pwa-update' : 'pwa-update'}>
    <div role="status">
      <span>{t('Version {version} is available.', { version: latest.version })}</span>
      {latest.notes && <p className="pwa-update-notes">{latest.notes}</p>}
    </div>
    <div className="pwa-update-actions">
      <button type="button" className="send" onClick={() => location.reload()}>{t('Reload to update')}</button>
      <button type="button" className="ghost" onClick={latest.dismiss}>{t('Later')}</button>
    </div>
  </div>
}

function VersionInfo({ name, current, latest, web }: {
  name: string; current?: string; latest?: string | null; web?: boolean
}) {
  const available = latest && stableVersion.test(latest) ? latest : null
  const newer = available && current && isNewerVersion(available, current)
  return <section>
    <h3>{name}</h3>
    <dl className="versions">
      <dt>{t('Current version')}</dt><dd>{current ?? t('Loading…')}</dd>
      <dt>{t('Latest version')}</dt><dd>{latest === undefined ? t('Loading…') : available ?? t('Unavailable')}</dd>
    </dl>
    {newer && (web ? <button className="send" onClick={() => location.reload()}>{t('Reload to update')}</button> : <p>{t('Update available')}</p>)}
  </section>
}

export function VersionSection() {
  const [attempt, setAttempt] = useState(0)
  const [latest, setLatest] = useState<string | null>()
  const [desktop, setDesktop] = useState<{ current: string; latest: string | null }>()
  useEffect(() => {
    let active = true
    setLatest(undefined)
    setDesktop(undefined)
    webRelease(AbortSignal.timeout(10_000)).then(release => {
      if (active) setLatest(release?.version ?? null)
    }, () => { if (active) setLatest(null) })
    platform.getDesktopVersion?.().then(result => {
      if (active) setDesktop(result)
    }, () => { if (active) setDesktop({ current: t('Unavailable'), latest: null }) })
    return () => { active = false }
  }, [attempt])
  const busy = latest === undefined || (!!platform.getDesktopVersion && !desktop)
  return <div className="version-panel">
    <div aria-live="polite">
      <VersionInfo name={t('Web app')} current={version} latest={latest} web />
      {platform.getDesktopVersion && <VersionInfo name={t('Desktop app')} current={desktop?.current} latest={desktop?.latest} />}
    </div>
    <button className="ghost" disabled={busy} onClick={() => setAttempt(n => n + 1)}>{t('Check again')}</button>
  </div>
}
