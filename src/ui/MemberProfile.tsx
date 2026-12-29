import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { ReportButton } from './Reports'
import { createPortal } from 'react-dom'
import { rest } from '../api/rest'
import { MemberSchema, type Member } from '../gen/orbits/v1/auth_pb'
import { t } from '../i18n'
import { openDm, setUserBlock, useStore } from '../store/client'
import { Avatar, presenceLabel } from './common'

export function ProfileTrigger({ wsId, id, name, encrypted = false, className = 'profile-name', label, children }: {
  wsId?: string; id: bigint; name: string; encrypted?: boolean; className?: string; label?: string; children?: ReactNode
}) {
  const [open, setOpen] = useState(false)
  if (!wsId || !id) return children ?? <b>{name}</b>
  return <>
    <button type="button" className={className} aria-label={label} aria-haspopup="dialog" onClick={() => setOpen(true)}>{children ?? name}</button>
    {open && createPortal(<ProfileDialog key={`${wsId}:${id}`} wsId={wsId} id={id} encrypted={encrypted} onClose={() => setOpen(false)} />, document.body)}
  </>
}

export function ProfileAvatar({ encrypted, ...avatar }: ComponentProps<typeof Avatar> & { encrypted?: boolean }) {
  const status = presenceLabel(avatar.presence)
  return <ProfileTrigger wsId={avatar.ws} id={avatar.id} name={avatar.name} encrypted={encrypted} className="profile-avatar"
    label={status ? t('View profile: {name} ({status})', { name: avatar.name, status }) : t('View profile: {name}', { name: avatar.name })}>
    <Avatar {...avatar} />
  </ProfileTrigger>
}

function ProfileDialog({ wsId, id, encrypted, onClose }: { wsId: string; id: bigint; encrypted: boolean; onClose(): void }) {
  const box = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const mine = useStore(s => s.me?.id === id)
  const blocked = useStore(s => s.blocked.has(id))
  const publicServer = useStore(s => s.account?.publicServer)
  const [member, setMember] = useState<Member>()
  const [unavailable, setUnavailable] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string>()
  useLayoutEffect(() => {
    const dialog = box.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  useEffect(() => {
    let active = true
    rest('GET', `/v1/workspaces/${wsId}/members/${id}`, MemberSchema).then(
      result => { if (active) { setMember(result); setUnavailable(!result.user) } },
      () => { if (active) setUnavailable(true) },
    )
    return () => { active = false }
  }, [wsId, id])

  const user = member?.user
  const profile = member?.profile
  const name = profile?.displayName || user?.displayName || user?.handle || ''
  async function message() {
    setSending(true)
    setError(undefined)
    try { await openDm(wsId, id, encrypted); onClose() }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); setSending(false) }
  }

  async function toggleBlock() {
    setSending(true)
    setError(undefined)
    try { await setUserBlock(id, !blocked) }
    catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setSending(false) }
  }

  return (
    <dialog ref={box} className="dialog member-profile" aria-labelledby={titleId} onCancel={e => { e.preventDefault(); onClose() }}>
      <div className="dialog-head">
        <h2 id={titleId}>{t('Profile')}</h2>
        <button className="ghost" type="button" onClick={onClose} aria-label={t('Close')}>✕</button>
      </div>
      {unavailable ? <p role="alert">{t('Could not load this profile')}</p> : !user ? <p role="status">{t('Loading…')}</p> : (
        <>
          <div className="profile-row">
            <Avatar id={id} ws={wsId} name={name} className="av big" upload={profile?.avatarUploadId || user.avatarUploadId} />
            <div><strong>{name}</strong><p>@{user.handle}</p>{profile?.title && <p>{profile.title}</p>}</div>
          </div>
          {!mine && <div className="dialog-actions">
            <ReportButton userId={id} />
            {(publicServer || blocked) && <button className="ghost" type="button" disabled={sending} onClick={() => void toggleBlock()}>
              {blocked ? t('Unblock') : t('Block user')}
            </button>}
            {!blocked && <button className="send" type="button" disabled={sending} onClick={() => void message()}>
              {encrypted ? t('Message securely') : t('Message')}
            </button>}
          </div>}
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </dialog>
  )
}
