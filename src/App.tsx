import { Fragment, useEffect } from 'react'
import { useLocale } from './i18n'
import { boot, useStore } from './store/client'
import { useTheme } from './ui/common'
import { DialogHost } from './ui/dialog'
import { Login } from './ui/Login'
import { Shell } from './ui/Shell'
import { PwaUpdate, PwaUpdateProvider } from './ui/PwaUpdate'

export function App() {
  useTheme()
  const lang = useLocale() // every t() re-renders in the new language
  const phase = useStore(s => s.phase)
  const notice = useStore(s => s.notice)
  useEffect(() => { void boot() }, [])
  if (phase === 'boot') return <div className="center" />
  return <PwaUpdateProvider>
    <Fragment key={lang}>{phase === 'signed-out' ? <><Login notice={notice} /><PwaUpdate floating /></> : <Shell />}<DialogHost /></Fragment>
  </PwaUpdateProvider>
}
