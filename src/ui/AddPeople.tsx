import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import type { Member } from '../gen/orbits/v1/auth_pb'
import type { Conversation } from '../gen/orbits/v1/timeline_pb'
import { addMembers, createChannel, createInvite, getState, hasScope, nameOf, notice, searchMembers, useStore } from '../store/client'
import { Avatar } from './common'
import { InviteLinks } from './Manage'
import { WorkspaceDialog } from './Workspaces'
import { t } from '../i18n'

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const MAX_EMAILS = 20 // the server's limit per invite

function MemberChips({ wsId, ids, onChange }: { wsId: string; ids: bigint[]; onChange(ids: bigint[]): void }) {
  if (!ids.length) return null
  return <div className="chips">{ids.map(id => {
    const name = nameOf(getState(), wsId, id)
    return <button key={String(id)} type="button" className="chip" title={t('Take out')}
      aria-label={`${t('Take out')}: ${name}`} onClick={() => onChange(ids.filter(x => x !== id))}>
      <Avatar id={id} ws={wsId} name={name} /><span className="nm">{name}</span>✕
    </button>
  })}</div>
}

/** Member search: pick one or more people, then act (start a DM or group, add to a conversation). */
export function MemberPicker({ wsId, action, e2eeOption, exclude = [], initial, onDone, onClose, onInvite }: {
  wsId: string; action: string; e2eeOption?: boolean; exclude?: bigint[]; initial?: bigint[]
  onDone(userIds: bigint[], encrypted: boolean): void; onClose(): void
  onInvite?(): void // offered when nobody else in the workspace can be picked
}) {
  const [q, setQ] = useState('')
  const [enc, setEnc] = useState(false)
  const [found, setFound] = useState<Member[]>([])
  const [picked, setPicked] = useState<bigint[]>(initial ?? [])
  useEffect(() => {
    let live = true
    const t = window.setTimeout(() => searchMembers(wsId, q).then(m => { if (live) setFound(m) }).catch(() => {}), 150)
    return () => { live = false; clearTimeout(t) }
  }, [q, wsId])
  const name = (id: bigint) => nameOf(getState(), wsId, id)
  const choices = found.filter(m => m.user && !exclude.includes(m.user.id) && !picked.includes(m.user.id))
  // Only people already in the workspace can be picked: say so instead of showing an empty list.
  const nobody = !q && choices.length === 0 && picked.length === 0 && found.length > 0
  const pick = (id: bigint) => { setPicked([...picked, id]); setQ('') }
  return (
    <div className="inline-form">
      <MemberChips wsId={wsId} ids={picked} onChange={setPicked} />
      <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={t('Find by name or handle')} aria-label={t('Find members')}
        onKeyDown={e => {
          if (e.key === 'Escape') { e.preventDefault(); onClose() }
          if (e.key === 'Enter') { if (q && choices[0]) pick(choices[0].user!.id); else if (!q && picked.length) onDone(picked, enc) }
        }} />
      {e2eeOption && <label className="e2ee-opt"><input type="checkbox" checked={enc} onChange={e => setEnc(e.target.checked)} /> {t('🔒 End-to-end encrypted')}</label>}
      <div className="picker">
        {choices.map(m => (
          <button key={String(m.user!.id)} className="ch" onClick={() => pick(m.user!.id)}>
            <Avatar id={m.user!.id} ws={wsId} name={name(m.user!.id)} />
            <span className="nm">{name(m.user!.id)}</span><small>@{m.user!.handle}</small>
          </button>
        ))}
        {nobody && (
          <div className="empty-hint">
            {t('Only people in this workspace can be added. Invite them to the workspace first.')}
            {onInvite && <> <button className="link" onClick={onInvite}>{t('Invite people')}</button></>}
          </div>
        )}
      </div>
      <div className="row-inline picker-actions">
        <button className="send" disabled={!picked.length && !initial} onClick={() => onDone(picked, enc)}>{action}{picked.length > 1 ? ` ${t('({n} people)', { n: picked.length })}` : ''}</button>
        <button className="ghost" onClick={onClose}>{t('Cancel')}</button>
      </div>
    </div>
  )
}

export function CreateChannelDialog({ wsId, me, first, onClose }: {
  wsId: string; me: bigint; first: boolean; onClose(): void
}) {
  const online = useStore(s => s.conn === 'online')
  const [name, setName] = useState(first ? 'general' : '')
  const [topic, setTopic] = useState('')
  const [isPrivate, setPrivate] = useState(false)
  const [encrypted, setEncrypted] = useState(false)
  const [members, setMembers] = useState<bigint[]>([])
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const title = name.trim().replace(/^#+/, '').trim()
  function close() {
    if (picking) setPicking(false)
    else if (!busy) onClose()
  }
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!title || busy || !online) return
    setBusy(true); setError('')
    try {
      await createChannel(wsId, title, topic.trim(), encrypted, isPrivate, members)
      onClose()
    } catch (err) { setError(errMsg(err)); setBusy(false) }
  }
  return <WorkspaceDialog title={picking ? t('Initial members') : t('Create a channel')} onClose={close}>
    {picking ? <MemberPicker wsId={wsId} action={t('Save')} initial={members} exclude={[me]} onClose={close}
      onDone={ids => { setMembers(ids); setPicking(false) }} /> : (
      <form className="workspace-form channel-form" onSubmit={submit}>
        <fieldset className="choices">
          <legend>{t('Channel visibility')}</legend>
          <label><input type="radio" name="visibility" checked={!isPrivate} onChange={() => setPrivate(false)} />{t('Public: visible in this workspace')}</label>
          <label><input type="radio" name="visibility" checked={isPrivate} onChange={() => setPrivate(true)} />{t('Private: only invited members')}</label>
        </fieldset>
        <label>{t('Channel name')}<input autoFocus required maxLength={80} placeholder={t('New channel name')} value={name} onChange={e => setName(e.target.value)} /></label>
        <label>{t('Channel description (optional)')}<textarea rows={2} maxLength={250} value={topic} onChange={e => setTopic(e.target.value)} /></label>
        <label className="check"><input type="checkbox" name="e2ee" checked={encrypted} onChange={e => setEncrypted(e.target.checked)} />{t('🔒 End-to-end encrypted')}</label>
        <div className="dialog-head"><strong>{t('Initial members')}</strong>
          <button type="button" className="ghost" disabled={busy} onClick={() => setPicking(true)}>{t('Add members')}</button>
        </div>
        <MemberChips wsId={wsId} ids={members} onChange={setMembers} />
        {error && <div className="err" role="alert">{error}</div>}
        <div className="dialog-actions">
          <button type="button" className="ghost" disabled={busy} onClick={close}>{t('Cancel')}</button>
          <button className="send" disabled={busy || !title || !online}>{first ? t('Start chatting') : t('Create a channel')}</button>
        </div>
      </form>
    )}
  </WorkspaceDialog>
}

/** "Add members" from a conversation's member list: only people already in the workspace. */
export function AddPeopleDialog({ conv, onClose }: { conv: Conversation; onClose(): void }) {
  const wsId = String(conv.workspaceId)
  const canInvite = useStore(s => hasScope(s, wsId, 'members:invite'))
  const [inviting, setInviting] = useState(false)
  if (inviting) return <InviteDialog wsId={wsId} onClose={onClose} />
  return (
    <Modal title={t('Add members')} onClose={onClose}>
      <MemberPicker wsId={wsId} action={t('Add')} exclude={conv.memberIds} onClose={onClose}
        onInvite={canInvite ? () => setInviting(true) : undefined}
        onDone={ids => { onClose(); addMembers(String(conv.id), ids).catch(e => notice(errMsg(e))) }} />
    </Modal>
  )
}

/** "Invite people" next to the workspace name: new people by email or a reusable link. */
export function InviteDialog({ wsId, onClose }: { wsId: string; onClose(): void }) {
  const [tab, setTab] = useState<'email' | 'link'>('email')
  return (
    <Modal title={t('Invite people')} onClose={onClose}>
      <div className="tabs" role="tablist">
        {([['email', t('Invite by email')], ['link', t('Invite link')]] as const).map(([id, label]) =>
          <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>)}
      </div>
      {tab === 'email' ? <EmailInvite wsId={wsId} onSent={onClose} /> : <InviteLinks wsId={wsId} />}
    </Modal>
  )
}

export function Modal({ title, onClose, children }: { title: string; onClose(): void; children: ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [onClose])
  return (
    <div className="dialog-back" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="dialog wide" role="dialog" aria-modal="true" aria-labelledby="add-people-title">
        <div className="dialog-head">
          <h2 id="add-people-title">{title}</h2>
          <button className="ghost" onClick={onClose} aria-label={t('Close')}>✕</button>
        </div>
        {children}
      </div>
    </div>
  )
}

function EmailInvite({ wsId, onSent }: { wsId: string; onSent(): void }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const emails = [...new Set(text.split(/[\s,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean))]
  const bad = emails.filter(e => !EMAIL.test(e))

  async function send(e: FormEvent) {
    e.preventDefault()
    if (!emails.length || bad.length || emails.length > MAX_EMAILS) return
    setBusy(true); setError(undefined)
    try {
      await createInvite(wsId, emails.length, 7 * 86_400, emails) // one use per person, valid for a week
      notice(t('Invites sent to {n} people', { n: emails.length }))
      onSent()
    } catch (err) { setError(errMsg(err)) } finally { setBusy(false) }
  }

  return (
    <form className="email-invite" onSubmit={send}>
      <label>{t('Email addresses')}
        <textarea autoFocus rows={3} value={text} onChange={e => setText(e.target.value)} placeholder="name@example.com, …" />
      </label>
      <p className="muted small">{t('Each person gets a link to join the workspace, valid for 7 days.')}</p>
      {bad.length > 0 && <div className="err" role="alert">{t('Not an email address: {list}', { list: bad.join(', ') })}</div>}
      {emails.length > MAX_EMAILS && <div className="err" role="alert">{t('At most {n} addresses at a time', { n: MAX_EMAILS })}</div>}
      {error && <div className="err" role="alert">{error}</div>}
      <div className="dialog-actions">
        <button className="send" disabled={busy || !emails.length || bad.length > 0 || emails.length > MAX_EMAILS}>
          {emails.length > 1 ? t('Send {n} invites', { n: emails.length }) : t('Send invite')}
        </button>
      </div>
    </form>
  )
}
