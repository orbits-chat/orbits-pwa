import { useEffect, useRef, useState, type FormEvent } from 'react'
import { uploadBlob } from '../api/upload'
import type { Device } from '../gen/orbits/v1/auth_pb'
import { squareAvatar } from '../lib/media'
import {
  changePassword, deleteAccount, listDevices, notice, resendVerification, revokeDevice, updateMe, updateProfile, useStore,
} from '../store/client'
import { Avatar } from './common'
import { confirmDialog } from './dialog'
import { locale, msg, t } from '../i18n'

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const LANGUAGES: [string, string][] = [['', msg('Server default')], ['en', 'English'], ['ko', '한국어'], ['ja', '日本語'], ['de', 'Deutsch']]

/** This workspace's profile: name, title and avatar (D10: profiles are per workspace). */
export function ProfileSection({ wsId }: { wsId: string }) {
  const me = useStore(s => s.me!)
  const member = useStore(s => s.members.get(wsId)?.get(String(me.id)))
  const ws = useStore(s => s.workspaces.find(w => String(w.id) === wsId))
  const [busy, setBusy] = useState(false)
  const file = useRef<HTMLInputElement>(null)

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    try {
      await updateProfile(wsId, { displayName: String(f.get('name') ?? '').trim(), title: String(f.get('title') ?? '').trim() })
      notice(t('Profile saved'))
    } catch (err) { notice(errMsg(err)) }
  }

  async function setAvatar(f: File) {
    setBusy(true)
    try {
      const blob = await squareAvatar(f)
      const id = await uploadBlob(blob, 'avatar.webp')
      await updateProfile(wsId, { avatarUploadId: id })
    } catch (err) { notice(t('Could not change the photo: {error}', { error: errMsg(err) })) } finally { setBusy(false) }
  }

  return (
    <section>
      <h3>{t('Profile in {workspace}', { workspace: ws?.name ?? '' })}</h3>
      <div className="profile-row">
        <Avatar id={me.id} ws={wsId} name={member?.profile?.displayName || me.displayName || me.handle} className="av big" />
        <div className="row-inline">
          <input ref={file} type="file" accept="image/*" hidden aria-label={t('Profile photo')}
            onChange={e => { const f = e.target.files?.[0]; if (f) void setAvatar(f); e.target.value = '' }} />
          <button className="ghost" disabled={busy} onClick={() => file.current?.click()}>{busy ? t('Uploading…') : t('Change photo')}</button>
          {!!member?.profile?.avatarUploadId && <button className="ghost" disabled={busy} onClick={() => void updateProfile(wsId, { avatarUploadId: 0n }).catch(e => notice(errMsg(e)))}>{t('Remove photo')}</button>}
        </div>
      </div>
      <form className="form" onSubmit={save} key={String(member?.profile?.updatedAt ?? 0)}>
        <label>{t('Name in this workspace')}<input name="name" maxLength={64} defaultValue={member?.profile?.displayName} placeholder={me.displayName || me.handle} /></label>
        <label>{t('Title')}<input name="title" maxLength={100} defaultValue={member?.profile?.title} placeholder={t('e.g. Backend engineering')} /></label>
        <button className="send">{t('Save')}</button>
      </form>
    </section>
  )
}

export function AccountSection() {
  const acc = useStore(s => s.account)
  const me = useStore(s => s.me!)

  async function onName(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const name = String(new FormData(e.currentTarget).get('name') ?? '').trim()
    try { await updateMe({ displayName: name }); notice(t('Saved')) } catch (err) { notice(errMsg(err)) }
  }
  async function onPassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = e.currentTarget
    const f = new FormData(form)
    if (f.get('next') !== f.get('again')) return notice(t('The new passwords differ'))
    try {
      await changePassword(String(f.get('current')), String(f.get('next')))
      form.reset()
      notice(t('Password changed. Your other devices were signed out.'))
    } catch (err) { notice(errMsg(err)) }
  }
  async function onDelete(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const pw = String(new FormData(e.currentTarget).get('password') ?? '')
    if (!(await confirmDialog({ title: t('Delete account'), body: t('Delete your account? This cannot be undone. Your messages stay, as "Deleted user".'), confirm: t('Delete account'), danger: true }))) return
    try { await deleteAccount(pw) } catch (err) { notice(errMsg(err)) }
  }

  return (
    <>
      <section>
        <h3>{t('Account')}</h3>
        <p className="muted">@{me.handle} · {acc?.email}
          {acc && !acc.emailVerified && <> · {t('not verified')} <button className="link" onClick={() => resendVerification().then(() => notice(t('Verification mail sent')), e => notice(errMsg(e)))}>{t('Send the verification mail again')}</button></>}
        </p>
        <form className="form" onSubmit={onName}>
          <label>{t('Default name (where a workspace profile has none)')}<input name="name" maxLength={64} defaultValue={me.displayName} /></label>
          <button className="send">{t('Save')}</button>
        </form>
        <label className="check">{t('Language')}
          <select value={acc?.locale ?? ''} onChange={e => updateMe({ locale: e.target.value }).catch(err => notice(errMsg(err)))}>
            {LANGUAGES.map(([v, l]) => <option key={v} value={v}>{v ? l : t(l)}</option>)}
          </select>
        </label>
      </section>
      <section>
        <h3>{t('Change password')}</h3>
        <form className="form" onSubmit={onPassword}>
          <label>{t('Current password')}<input name="current" type="password" required autoComplete="current-password" /></label>
          <label>{t('New password')}<input name="next" type="password" required minLength={8} autoComplete="new-password" /></label>
          <label>{t('Repeat the new password')}<input name="again" type="password" required minLength={8} autoComplete="new-password" /></label>
          <button className="send">{t('Change')}</button>
        </form>
      </section>
      <section>
        <h3>{t('Delete account')}</h3>
        <form className="form" onSubmit={onDelete}>
          <label>{t('Password')}<input name="password" type="password" required autoComplete="current-password" /></label>
          <button className="send danger-fill">{t('Delete account')}</button>
        </form>
      </section>
    </>
  )
}

/** Signed-in devices; any but this one can be signed out from here. */
export function DevicesSection() {
  const [list, setList] = useState<Device[]>()
  const reload = () => listDevices().then(setList, e => notice(errMsg(e)))
  useEffect(() => { void reload() }, [])
  return (
    <section>
      <h3>{t('Signed-in devices')}</h3>
      {list?.map(d => (
        <div key={String(d.id)} className="chan-row">
          <div>
            <b>{d.name || t('Device {id}', { id: d.id })}{d.current && t(' (this device)')}</b>
            <small>
              {t('signed in {date}', { date: new Date(Number(d.createdAt)).toLocaleDateString(locale()) })} · {t('last used {time}', { time: new Date(Number(d.lastUsedAt)).toLocaleString(locale()) })}
              {d.pushChannel ? t(' · gets push notifications') : ''}
            </small>
          </div>
          {!d.current && (
            <button className="ghost" onClick={async () => { if (await confirmDialog({ title: t('Sign out device'), body: t('Sign out {name}? It also leaves the encrypted conversations.', { name: d.name }), confirm: t('Sign out'), danger: true })) revokeDevice(d.id).then(reload, e => notice(errMsg(e))) }}>{t('Sign out')}</button>
          )}
        </div>
      ))}
    </section>
  )
}
