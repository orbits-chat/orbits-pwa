import { useEffect, useState, useSyncExternalStore } from 'react'
import { fileUrl } from '../api/upload'
import { locale, t } from '../i18n'
import { PresenceStatus } from '../gen/orbits/v1/frame_pb'
import { platform } from '../platform'
import { avatarOf, closeMain, useStore } from '../store/client'
import { Icon } from './Icon'

const COLORS = ['#d9734e', '#4e8ad9', '#5b9e6a', '#9e5b8a', '#9e8a5b', '#5b8a9e', '#7c6cff', '#c2577a']

/** A user's avatar: their uploaded image when they have one (workspace profile first), else their initial. */
export function Avatar({ id, name, presence, ws, className = 'av', upload }: { id: bigint; name: string; presence?: PresenceStatus; ws?: string; className?: string; upload?: bigint }) {
  const uploadId = useStore(s => upload ?? avatarOf(s, ws, id))
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    setUrl(undefined)
    if (!uploadId) return
    let live = true
    fileUrl(uploadId).then(u => live && setUrl(u), () => {})
    return () => { live = false }
  }, [uploadId])
  const color = COLORS[Number((id < 0n ? -id : id) % BigInt(COLORS.length))]
  const cls = presence === PresenceStatus.ONLINE ? 'on' : presence === PresenceStatus.AWAY ? 'away' : presence === undefined ? '' : 'off'
  return (
    <span className={className} style={{ background: color }} aria-hidden>
      {url ? <img src={url} alt="" onError={() => setUrl(undefined)} /> : [...name][0]?.toUpperCase() ?? '?'}
      {cls && <i className={`pres ${cls}`} title={presenceLabel(presence)} />}
    </span>
  )
}

/** The presence as words, for labels and tooltips: never colour alone. Anything not online or away reads as offline. */
export function presenceLabel(presence?: PresenceStatus) {
  if (presence === undefined) return undefined
  return presence === PresenceStatus.ONLINE ? t('Online') : presence === PresenceStatus.AWAY ? t('Away') : t('Offline')
}

type Theme = 'light' | 'dark'
const systemTheme = (): Theme => (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')

const themeListeners = new Set<() => void>()
const currentTheme = (): Theme => (platform.getItem('theme') as Theme | null) ?? systemTheme()
const subscribeTheme = (l: () => void) => {
  const mq = matchMedia('(prefers-color-scheme: dark)')
  themeListeners.add(l)
  mq.addEventListener('change', l)
  return () => { themeListeners.delete(l); mq.removeEventListener('change', l) }
}

/** Follows the OS until the user picks one; the pick is remembered. */
export function useTheme(): [Theme, () => void] {
  const theme = useSyncExternalStore(subscribeTheme, currentTheme)
  useEffect(() => { document.documentElement.dataset.theme = theme }, [theme])
  const toggle = () => {
    platform.setItem('theme', theme === 'dark' ? 'light' : 'dark')
    themeListeners.forEach(l => l())
  }
  return [theme, toggle]
}

export function ThemeButton() {
  const [theme, toggle] = useTheme()
  return (
    <button className="theme-btn" onClick={toggle} title={t('Switch theme')}>
      <Icon name={theme === 'dark' ? 'sun' : 'moon'} /> {theme === 'dark' ? t('Light') : t('Dark')}
    </button>
  )
}

// Intl formatters are expensive to create: one set per UI language, reused for every row
const fmts = new Map<string, { time: Intl.DateTimeFormat; short: Intl.DateTimeFormat; day: Intl.DateTimeFormat }>()
function fmt() {
  const l = locale()
  let f = fmts.get(l)
  if (!f) {
    f = {
      time: new Intl.DateTimeFormat(l, { hour: 'numeric', minute: '2-digit' }),
      short: new Intl.DateTimeFormat(l, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
      day: new Intl.DateTimeFormat(l, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' }),
    }
    fmts.set(l, f)
  }
  return f
}

export function formatTime(ms: bigint, short = false) {
  return (short ? fmt().short : fmt().time).format(Number(ms))
}

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`

export function formatDay(ms: bigint) {
  const d = new Date(Number(ms))
  const today = new Date()
  const y = new Date(); y.setDate(today.getDate() - 1)
  if (dayKey(d) === dayKey(today)) return t('Today')
  if (dayKey(d) === dayKey(y)) return t('Yesterday')
  return fmt().day.format(d)
}

/** Small screens only (CSS hides it otherwise): back to the conversation list. */
export function BackButton() {
  return <button className="back" onClick={closeMain} aria-label={t('Back to the list')}><Icon name="back" /></button>
}
