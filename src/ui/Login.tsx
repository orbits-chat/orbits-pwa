import { useEffect, useState, type FormEvent } from 'react'
import { rest } from '../api/rest'
import { ServerPolicySchema } from '../gen/orbits/v1/admin_pb'
import { t } from '../i18n'
import { login, signup, useStore } from '../store/client'
import { ThemeButton } from './common'
import { OfficialLegal } from './OfficialLegal'
import logo from '../../branding/prod/web/icon-192.png'

export function Login({ notice }: { notice?: string }) {
  const invite = useStore(s => s.pendingInvite)
  const [publicServer, setPublicServer] = useState(false)
  const [webSignup, setWebSignup] = useState<boolean>()
  useEffect(() => {
    let active = true
    void rest('GET', '/v1/auth/web-signup', ServerPolicySchema).then(p => {
      if (active) { setPublicServer(p.publicServer); setWebSignup(p.publicServer) }
    }).catch(async () => {
      const policy = await rest('GET', '/v1/auth/policy', ServerPolicySchema).catch(() => null)
      if (active) { setPublicServer(!!policy?.publicServer); setWebSignup(false) }
    })
    return () => { active = false }
  }, [])
  const params = new URLSearchParams(window.location.search)
  const workspaceSignup = !invite && params.get('createWorkspace') === '1' && params.get('signup') === '1'
  const [mode, setMode] = useState<'login' | 'signup'>(params.get('signin') !== '1' && (invite || workspaceSignup) ? 'signup' : 'login')
  useEffect(() => {
    if (!webSignup || mode !== 'signup') return
    const url = new URL('/onboarding/workspace/signup.html', location.origin)
    if (invite) url.searchParams.set('invite', invite)
    if (!invite && new URLSearchParams(location.search).get('createWorkspace') === '1') url.searchParams.set('createWorkspace', '1')
    url.searchParams.set('lang', new URLSearchParams(location.search).get('lang') || localStorage.getItem('locale') || navigator.language)
    location.replace(url)
  }, [webSignup, mode, invite, workspaceSignup])
  const [f, setF] = useState({ handle: '', password: '', displayName: '', email: '', inviteCode: invite ?? '' })
  const [error, setError] = useState(notice)
  const [busy, setBusy] = useState(false)
  const field = (k: keyof typeof f) => ({ value: f[k], onChange: (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value }) })

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      if (mode === 'login') await login(f.handle.trim(), f.password)
      else await signup({ ...f, handle: publicServer ? '' : f.handle.trim(), email: f.email.trim(), inviteCode: f.inviteCode.trim() })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (mode === 'signup' && webSignup !== false) return <div className="center" role="status">Orbits…</div>
  return (
    <div className="center">
      <form className="card" onSubmit={submit}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h1 className="wordmark"><img src={logo} width="33" height="33" alt="" />orbits</h1>
          <ThemeButton />
        </div>
        <p>{workspaceSignup
          ? (mode === 'login' ? t('Sign in to create a workspace.') : t('Sign up to create a workspace.'))
          : (mode === 'login' ? t('Sign in to your account.') : t('Create a new account.'))}</p>
        {invite && <p className="muted">{t('You have been invited.')} {mode === 'login' ? t('Sign in to join the workspace.') : t('Sign up to join the workspace.')}</p>}
        {(!publicServer || mode === 'login') && <label>{publicServer ? `${t('Email')} / ${t('Handle')}` : t('Handle')}<input required autoComplete="username" autoCapitalize="none" {...field('handle')} /></label>}
        {mode === 'signup' && (
          <>
            <label>{t('Display name')}<input required pattern={publicServer ? '.*\\S.*' : undefined} maxLength={64} autoComplete="name" {...field('displayName')} /></label>
            <label>{t('Email')}<input required type="email" autoComplete="email" {...field('email')} /></label>
          </>
        )}
        <label>{t('Password')}<input required type="password" minLength={mode === 'signup' ? 8 : undefined} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} {...field('password')} /></label>
        {mode === 'signup' && !workspaceSignup && <label>{t('Invite code (leave empty for the first account)')}<input {...field('inviteCode')} /></label>}
        {error && <div className="err" role="alert">{error}</div>}
        <button className="primary" disabled={busy}>{mode === 'login' ? t('Sign in') : t('Sign up')}</button>
        <button type="button" className="link" onClick={() => { setMode(mode === 'login' ? 'signup' : 'login'); setError(undefined) }}>
          {mode === 'login' ? t('No account? Sign up') : t('Have an account? Sign in')}
        </button>
        <OfficialLegal />
      </form>
    </div>
  )
}
