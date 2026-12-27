import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { t } from '../i18n'
import { platform } from '../platform'
import { Modal } from './AddPeople'

const hub = 'https://orbits-chat.team/legal/ko/'
const official = ['https://web.orbits-chat.team', 'https://orbits-app.startupme.me']

function NoticeLink({ url, title }: { url: string; title: string }) {
  const [open, setOpen] = useState(false)
  const link = <a href={url} target="_blank" rel="noreferrer">{title} ↗</a>
  if (url !== hub || !official.includes(location.origin)) return link
  return <>
    <button type="button" className="link" onClick={() => setOpen(true)}>{title}</button>
    {open && createPortal(<Modal title={title} onClose={() => setOpen(false)}>
      <iframe className="official-legal" title={title} src={hub} sandbox="allow-popups allow-popups-to-escape-sandbox" referrerPolicy="no-referrer" />
      {link}
    </Modal>, document.body)}
  </>
}

export function OfficialLegal() {
  return official.includes(platform.apiBase || location.origin) ? <NoticeLink url={hub} title={t('Official server legal & terms (Korean)')} /> : null
}

export function ServerNotice({ more = false }: { more?: boolean }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    fetch(platform.apiBase + '/v1/server-notice', { headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error', signal: controller.signal })
      .then(async r => {
        if (!r.ok) return
        const value = await r.json()
        if (typeof value !== 'string' || !value.startsWith('https://')) return
        const link = new URL(value)
        if (!controller.signal.aborted && !link.username && !link.password) setUrl(link.href)
      }).catch(() => {})
    return () => controller.abort()
  }, [])
  if (!url) return null
  const link = <NoticeLink url={url} title={t('Server notices')} />
  return more ? <details className="server-more"><summary>{t('More')}</summary>{link}</details> : link
}
