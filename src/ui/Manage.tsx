import { useEffect, useState } from 'react'
import type { Invite, InviteInfo } from '../gen/orbits/v1/auth_pb'
import { Conversation_Kind, MessageStyle, type Conversation } from '../gen/orbits/v1/timeline_pb'
import {
  createInvite, deleteConversation, getState, hasScope, inviteLink, leaveConversation, listInvites, nameOf, notice,
  openSafety, revokeInvite, setMessageStyle, updateConversation, useStore,
} from '../store/client'
import { choiceDialog, confirmDialog, promptDialog } from './dialog'
import { Icon } from './Icon'
import { locale, t } from '../i18n'

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const DAY = 86_400

/** Invites for the current workspace (members:invite): make one, copy its link, see and revoke live ones. */
/** Invite links of a workspace: make one (shown once) and see or cancel the live ones. */
export function InviteLinks({ wsId }: { wsId: string }) {
  const [uses, setUses] = useState(0)
  const [days, setDays] = useState(7)
  const [made, setMade] = useState<Invite>()
  const [list, setList] = useState<InviteInfo[]>()
  useStore(s => s.members)

  const reload = () => listInvites(wsId).then(setList).catch(e => notice(errMsg(e)))
  useEffect(() => { void reload() }, [wsId]) // eslint-disable-line react-hooks/exhaustive-deps

  async function make() {
    try { setMade(await createInvite(wsId, uses, days * DAY)); void reload() } catch (e) { notice(errMsg(e)) }
  }
  function copy(text: string) {
    navigator.clipboard.writeText(text).then(() => notice(t('Copied')), () => notice(t('Could not copy')))
  }

  return (
    <div className="invite-links">
        <section>
          <h3>{t('New invite')}</h3>
          <div className="row-inline">
            <label className="check">{t('Uses')}
              <select value={uses} onChange={e => setUses(Number(e.target.value))}>
                <option value={0}>{t('Unlimited')}</option>{[1, 5, 25].map(n => <option key={n} value={n}>{t('{n} times', { n })}</option>)}
              </select>
            </label>
            <label className="check">{t('Valid for')}
              <select value={days} onChange={e => setDays(Number(e.target.value))}>
                {[1, 7, 30].map(n => <option key={n} value={n}>{t('{n} days', { n })}</option>)}
              </select>
            </label>
            <button className="send" onClick={() => void make()}>{t('Create invite')}</button>
          </div>
          {made && (
            <div className="invite-made">
              <p>{t('Pass on this link or code. The code is shown only now.')}</p>
              <div className="row-inline"><code className="invite-link">{inviteLink(made.code)}</code><button className="ghost" onClick={() => copy(inviteLink(made.code))}>{t('Copy link')}</button></div>
              <div className="row-inline"><code>{made.code}</code><button className="ghost" onClick={() => copy(made.code)}>{t('Copy code')}</button></div>
            </div>
          )}
        </section>
        <section>
          <h3>{t('Live invites')}</h3>
          {list?.length === 0 && <p className="muted">{t('None')}</p>}
          {list?.map(i => (
            <div key={i.id} className="chan-row">
              <div>
                <b>{t('Made by {name}', { name: nameOf(getState(), wsId, i.createdBy) })}</b>
                <small>{t('Used {n} times', { n: i.uses })}{i.maxUses ? ` / ${i.maxUses}` : ''} · {t('until {time}', { time: new Date(Number(i.expiresAt)).toLocaleString(locale()) })}</small>
              </div>
              <button className="ghost" onClick={() => revokeInvite(wsId, i.id).then(reload, e => notice(errMsg(e)))}>{t('Cancel')}</button>
            </div>
          ))}
        </section>
    </div>
  )
}

/** The ⋯ menu in a conversation header: rename, archive, leave, delete (what the user may do). */
export function ConversationMenu({ conv, label }: { conv: Conversation; label: string }) {
  const id = String(conv.id)
  const canManage = useStore(s => hasScope(s, String(conv.workspaceId), 'channels:manage'))
  const isDm = conv.kind === Conversation_Kind.DM
  const run = (p: Promise<unknown>) => p.catch(e => notice(errMsg(e)))
  const close = (e: { currentTarget: HTMLElement }) => e.currentTarget.closest('details')?.removeAttribute('open')
  const items: [string, () => void][] = []
  if (conv.e2ee) items.push([t('Safety numbers…'), () => openSafety(id)])
  // ORB-50: your own choice for this conversation, synced to your other devices; other members keep theirs
  items.push([t('Message style…'), async () => {
    const current = conv.messageStyle === MessageStyle.BUBBLES ? MessageStyle.BUBBLES : MessageStyle.LIST
    const v = await choiceDialog({ title: t('Message style'), body: t('Only you see this style. Your other devices use it too.'), confirm: t('Save'), value: String(current),
      choices: [{ value: String(MessageStyle.LIST), label: t('List') }, { value: String(MessageStyle.BUBBLES), label: t('Chat bubbles') }] })
    if (v !== null && Number(v) !== current) void run(setMessageStyle(id, Number(v) as MessageStyle))
  }])
  if (!isDm && !conv.selfChat && (canManage || conv.kind === Conversation_Kind.GROUP)) {
    items.push([t('Rename'), async () => {
      const name = await promptDialog({ title: t('Rename'), label: t('New name'), value: conv.name, confirm: t('Change') })
      if (name && name !== conv.name) void run(updateConversation(id, { name }))
    }])
  }
  if (!isDm && !conv.selfChat && canManage) items.push([conv.archived ? t('Unarchive') : t('Archive'), () => void run(updateConversation(id, { archived: !conv.archived }))])
  if (!isDm) items.push([t('Leave'), async () => { if (await confirmDialog({ title: t('Leave the conversation'), body: t('Leave {name}?', { name: label }), confirm: t('Leave') })) void run(leaveConversation(id)) }])
  if (canManage) items.push([t('Delete'), async () => { if (await confirmDialog({ title: t('Delete the conversation'), body: t('Delete {name}? Every message and file goes.', { name: label }), confirm: t('Delete'), danger: true })) void run(deleteConversation(id)) }])
  if (items.length === 0) return null
  return (
    <details className="menu">
      <summary aria-label={t('Conversation menu')} title={t('Conversation menu')}><Icon name="more" /></summary>
      <div className="menu-items">
        {items.map(([label, fn]) => <button key={label} className={label === t('Delete') ? 'danger' : ''} onClick={e => { close(e); fn() }}>{label}</button>)}
      </div>
    </details>
  )
}
