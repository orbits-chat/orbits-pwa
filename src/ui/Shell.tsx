import { memo, useEffect, useMemo, useState, type FormEvent } from 'react'
import type { Member } from '../gen/orbits/v1/auth_pb'
import { PresenceStatus, Typing_Kind } from '../gen/orbits/v1/frame_pb'
import { Conversation_Kind, type Conversation } from '../gen/orbits/v1/timeline_pb'
import {
  acceptInvite, addMembers, createChannel, createGroup, createWorkspace, getState, hasScope, joinChannel, listChannels, logout,
  openInvites, openSafety, openSearch, removeMember, toggleMembers,
  enablePush, nameOf, notice, openBrowser, openDm, openSettings, searchMembers, selectConversation, selectWorkspace, sendMessage, setTopic, useStore,
  type State, useView,
} from '../store/client'
import { Avatar, BackButton, ThemeButton } from './common'
import { platform } from '../platform'
import { confirmDialog } from './dialog'
import { msg, t } from '../i18n'
import { Composer } from './Composer'
import { ConversationMenu, InvitePanel } from './Manage'
import { SafetyPanel } from './Safety'
import { SearchPanel } from './Search'
import { ConversationLevel, SettingsPanel } from './Settings'
import { ThreadPanel, Timeline } from './Timeline'

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function convName(s: State, c: Conversation): string {
  if (c.kind === Conversation_Kind.CHANNEL || c.name) return c.name
  const others = c.memberIds.filter(id => id !== s.me?.id)
  if (others.length === 0) return nameOf(s, String(c.workspaceId), s.me!.id)
  return others.map(id => nameOf(s, String(c.workspaceId), id)).join(', ')
}

export function Shell() {
  const wsId = useStore(s => s.wsId)
  const convId = useStore(s => s.convId)
  const conv = useStore(s => (s.convId ? s.convs.get(s.convId) : undefined))
  const workspaces = useStore(s => s.workspaces)
  const toast = useStore(s => s.notice)
  const panel = useStore(s => s.panel)
  const thread = useStore(s => s.thread)
  const membersOpen = useStore(s => s.membersOpen)
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openSearch() } }
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [])

  return (
    <>
      {workspaces.length === 0 ? <NoWorkspace /> : (
        <div className={`app${conv ? '' : ' no-members'}${conv && thread ? ' with-thread' : ''}${conv || panel ? ' main-open' : ''}${membersOpen ? ' members-open' : ''}`}>
          <Rail />
          <Sidebar wsId={wsId} convId={convId} browsing={panel === 'browse'} />
          <main className="main">
            {conv ? <ConversationView conv={conv} />
              : panel === 'browse' && wsId ? <ChannelBrowser wsId={wsId} />
              : panel === 'settings' ? <SettingsPanel wsId={wsId} />
              : panel === 'invite' && wsId ? <InvitePanel wsId={wsId} />
              : panel === 'search' ? <SearchPanel wsId={wsId} />
              : panel === 'safety' ? <SafetyPanel />
              : <div className="placeholder"><div>{t('Pick a conversation on the left')}<br /><br /><ThemeButton /></div></div>}
          </main>
          {conv && (thread && thread.convId === convId ? <ThreadPanel conv={conv} rootSeq={thread.rootSeq} /> : <MembersPanel conv={conv} />)}
        </div>
      )}
      {toast && <div className="toast" role="status">{toast}<button onClick={() => notice()} aria-label={t('Close')}>✕</button></div>}
    </>
  )
}

function Rail() {
  const workspaces = useStore(s => s.workspaces)
  const wsId = useStore(s => s.wsId)
  const convs = useStore(s => s.convs)
  const unreadByWs = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of convs.values()) m.set(String(c.workspaceId), (m.get(String(c.workspaceId)) ?? 0) + c.unreadCount)
    return m
  }, [convs])
  return (
    <nav className="rail" aria-label={t('Workspaces')}>
      {workspaces.map(w => {
        const id = String(w.id)
        const n = id === wsId ? 0 : unreadByWs.get(id) ?? 0
        return (
          <button key={id} className={`ws${id === wsId ? ' on' : ''}`} title={w.name} onClick={() => selectWorkspace(id)}>
            {[...w.name].slice(0, 2).join('').toUpperCase()}
            {n > 0 && <span className="dot">{n > 99 ? '99+' : n}</span>}
          </button>
        )
      })}
    </nav>
  )
}

function Sidebar({ wsId, convId, browsing }: { wsId?: string; convId?: string; browsing: boolean }) {
  useStore(s => s.convs)
  useStore(s => s.conn)
  useStore(s => s.push)
  useStore(s => s.e2eePending)
  const s = useView()
  const ws = s.workspaces.find(w => String(w.id) === wsId)
  const [creating, setCreating] = useState(false)
  const [dmPicking, setDmPicking] = useState(false)
  const { channels, dms } = useMemo(() => {
    const mine = [...s.convs.values()].filter(c => String(c.workspaceId) === wsId && !c.archived)
    return {
      channels: mine.filter(c => c.kind === Conversation_Kind.CHANNEL).sort((a, b) => a.name.localeCompare(b.name)),
      dms: mine.filter(c => c.kind !== Conversation_Kind.CHANNEL).sort((a, b) => (b.lastActivityAt > a.lastActivityAt ? 1 : -1)),
    }
  }, [s.convs, wsId])

  async function onCreate(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const name = form.get('name')?.toString().trim().replace(/^#/, '')
    if (!name || !wsId) return
    try { await createChannel(wsId, name, form.get('e2ee') === 'on'); setCreating(false) } catch (err) { notice(errMsg(err)) }
  }

  const me = s.me!
  return (
    <aside className="side">
      <header>
        <b>{ws?.name}</b>
        {s.conn !== 'online' && <span className={`conn ${s.conn}`}>{s.conn === 'connecting' ? t('Connecting…') : t('Offline')}</span>}
        {hasScope(s, wsId, 'members:invite') && <button className="ghost" onClick={openInvites} title={t('Invite people')}>{t('Invite')}</button>}
        {(hasScope(s, wsId, 'workspace:admin') || s.serverScopes.includes('server:admin')) && (
          <button className="ghost" onClick={() => platform.openUrl(platform.appLink('/admin/'))} title={t('Admin console (new window)')}>{t('Admin')}</button>
        )}
      </header>
      <button className="search" onClick={openSearch}><span>{t('🔍 Search')}</span><kbd>Ctrl K</kbd></button>
      <div className="nav">
        <div className="sec">
          <span>{t('Channels')}</span>
          {hasScope(s, wsId, 'channels:create') && <button onClick={() => setCreating(!creating)} title={t('Create a channel')} aria-label={t('Create a channel')}>+</button>}
        </div>
        {creating && (
          <form className="inline-form" onSubmit={onCreate}>
            <input name="name" autoFocus placeholder={t('New channel name')} onKeyDown={e => e.key === 'Escape' && setCreating(false)} />
            <label className="e2ee-opt"><input type="checkbox" name="e2ee" /> {t('🔒 End-to-end encrypted')}</label>
          </form>
        )}
        {channels.length === 0 && !creating && <div className="empty-hint">{t('You are in no channels')}</div>}
        {channels.map(c => <ConvItem key={String(c.id)} c={c} on={String(c.id) === convId} />)}
        <button className={`ch${browsing ? ' on' : ''}`} onClick={openBrowser}><span className="h">⌕</span><span className="nm">{t('Browse channels')}</span></button>
        <div className="sec">
          <span>{t('Direct messages')}</span>
          <button onClick={() => setDmPicking(!dmPicking)} title={t('New message')} aria-label={t('New message')}>+</button>
        </div>
        {dmPicking && wsId && (
          <MemberPicker wsId={wsId} action={t('Start a conversation')} e2eeOption exclude={[s.me!.id]} onClose={() => setDmPicking(false)}
            onDone={(ids, enc) => {
              setDmPicking(false)
              const p = ids.length === 1 ? openDm(wsId, ids[0], enc) : createGroup(wsId, ids, enc)
              p.catch(e => notice(errMsg(e)))
            }} />
        )}
        {dms.length === 0 && !dmPicking && <div className="empty-hint">{t('No conversations')}</div>}
        {dms.map(c => <ConvItem key={String(c.id)} c={c} on={String(c.id) === convId} />)}
      </div>
      {s.e2eePending.length > 0 && (
        <button className="push-banner e2ee-banner" onClick={() => openSafety()}>
          <span>{t('🔐 {n} new devices waiting for approval', { n: s.e2eePending.length })}</span><span className="send">{t('Review')}</span>
        </button>
      )}
      {s.push === 'default' && (
        <div className="push-banner">
          <span>{t('To get notified of new messages')}</span>
          <button className="send" onClick={() => void enablePush(true)}>{t('Turn on notifications')}</button>
        </div>
      )}
      <div className="me">
        <Avatar id={me.id} ws={wsId} name={me.displayName || me.handle} presence={s.conn === 'online' ? PresenceStatus.ONLINE : PresenceStatus.OFFLINE} />
        <div><b>{me.displayName || me.handle}</b><small>@{me.handle}</small></div>
        <div className="ic">
          <button onClick={openSettings} title={t('Settings')} aria-label={t('Settings')}>⚙</button>
          <button onClick={() => void logout()} title={t('Sign out')} aria-label={t('Sign out')}>⎋</button>
        </div>
      </div>
    </aside>
  )
}

const ConvItem = memo(function ConvItem({ c, on }: { c: Conversation; on: boolean }) {
  const s = useView()
  const unread = c.unreadCount > 0 && !on
  const other = c.kind === Conversation_Kind.DM ? c.memberIds.find(id => id !== s.me?.id) : undefined
  const presence = useStore(st => (other ? st.presence.get(String(other)) : undefined))
  const name = convName(s, c)
  return (
    <button className={`ch${on ? ' on' : ''}${unread ? ' unread' : ''}`} onClick={() => void selectConversation(String(c.id))}>
      {c.kind === Conversation_Kind.CHANNEL
        ? <span className="h">{c.e2ee ? '🔒' : '#'}</span>
        : <Avatar id={other ?? -c.id} ws={other ? String(c.workspaceId) : undefined} name={name} presence={other ? presence ?? PresenceStatus.OFFLINE : undefined} />}
      <span className="nm">{c.e2ee && c.kind !== Conversation_Kind.CHANNEL ? '🔒 ' : ''}{name}</span>
      {c.mentionCount > 0 && !on ? <span className="n">{c.mentionCount}</span>
        : unread ? <span className="n">{c.unreadCount > 99 ? '99+' : c.unreadCount}</span>
        : c.e2ee ? <span className="lock">E2EE</span> : null}
    </button>
  )
})

function ConversationView({ conv }: { conv: Conversation }) {
  useStore(s => s.e2eeBlocked)
  const waiting = useStore(s => s.e2eeWaiting.includes(String(conv.id)))
  const s = useView()
  const id = String(conv.id)
  const wsId = String(conv.workspaceId)
  const name = convName(s, conv)
  const label = conv.e2ee ? `🔒 ${name}` : conv.kind === Conversation_Kind.CHANNEL ? `# ${name}` : name
  const [editingTopic, setEditingTopic] = useState(false)

  async function onTopic(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const topic = new FormData(e.currentTarget).get('topic')?.toString().trim() ?? ''
    try { await setTopic(id, topic); setEditingTopic(false) } catch (err) { notice(errMsg(err)) }
  }

  return (
    <>
      <div className="top">
        <BackButton />
        <b>{label}</b>
        {editingTopic ? (
          <form className="topic-form" onSubmit={onTopic}>
            <input name="topic" defaultValue={conv.topic} autoFocus placeholder={t('Topic')} aria-label={t('Topic')}
              onKeyDown={e => e.key === 'Escape' && setEditingTopic(false)} onBlur={() => setEditingTopic(false)} />
          </form>
        ) : (
          <button className="topic" onClick={() => setEditingTopic(true)} title={t('Edit the topic')}>{conv.topic || t('Add a topic')}</button>
        )}
        <div className="tools">
          <button className="members-btn" onClick={toggleMembers} title={t('Members')} aria-label={t('{n} members', { n: conv.memberCount })}>👥 {conv.memberCount}</button>
          <ConversationLevel convId={id} />
          <ConversationMenu conv={conv} label={label} />
          <ThemeButton />
        </div>
      </div>
      {conv.e2ee && s.e2eeBlocked
        ? <div className="placeholder">{t('🔒 Another tab or window of this browser handles encrypted conversations. Open it there.')}</div>
        : <>
            {waiting && (
              <div className="e2ee-wait">
                {t('🔐 This device is not in this encrypted conversation yet. Once another of your devices or a member checks the safety number and approves it, you can read and send from here.')}{' '}
                <button className="link" onClick={() => openSafety(id)}>{t('Show my safety number')}</button>
              </div>
            )}
            <Timeline key={id} conv={conv} />
            <TypingLine convId={id} wsId={String(conv.workspaceId)} />
            <Composer key={`c${id}`} convId={id} wsId={wsId} placeholder={t('Message {name}', { name: label })} disabled={conv.archived || waiting}
              encrypted={conv.e2ee}
              onSubmit={(text, picks, atts) => void sendMessage(id, text, picks, undefined, atts)} />
          </>}
      <div style={{ height: 10 }} />
    </>
  )
}

const TYPING_LABEL: Partial<Record<Typing_Kind, string>> = {
  [Typing_Kind.THINKING]: msg('thinking…'), [Typing_Kind.TOOL_USE]: msg('using tools…'), [Typing_Kind.UPLOADING]: msg('uploading files…'),
}

function TypingLine({ convId, wsId }: { convId: string; wsId: string }) {
  const users = useStore(s => s.typing.get(convId))
  const list = users ? [...users].map(([u, t]) => ({ name: nameOf(getState(), wsId, BigInt(u)), kind: t.kind })) : []
  const typers = list.filter(t => !TYPING_LABEL[t.kind])
  const agents = list.filter(t => TYPING_LABEL[t.kind])
  return (
    <div className="typing" aria-live="polite">
      {list.length > 0 && <i />}{list.length > 0 && <i />}{list.length > 0 && <i />}
      {agents.map(a => <span key={a.name}> {a.name} {t(TYPING_LABEL[a.kind]!)}</span>)}
      {typers.length > 0 && <> {typers.length > 2 ? t('Several people are typing…') : t('{names} is typing…', { names: typers.map(x => x.name).join(', ') })}</>}
    </div>
  )
}

function MembersPanel({ conv }: { conv: Conversation }) {
  useStore(s => s.presence)
  const s = useView()
  const [adding, setAdding] = useState(false)
  const wsId = String(conv.workspaceId)
  const convId = String(conv.id)
  const isDm = conv.kind === Conversation_Kind.DM
  const canRemove = !isDm && hasScope(s, wsId, 'channels:manage')
  const add = !isDm && (
    adding
      ? <MemberPicker wsId={wsId} action={t('Add')} exclude={conv.memberIds} onClose={() => setAdding(false)}
          onDone={ids => { setAdding(false); addMembers(convId, ids).catch(e => notice(errMsg(e))) }} />
      : <button className="ch" onClick={() => setAdding(true)}><span className="h">+</span><span className="nm">{t('Add members')}</span></button>
  )
  if (conv.memberIds.length === 0) {
    return <aside className="members"><div className="sec">{t('{n} members', { n: conv.memberCount })}</div>{add}</aside>
  }
  const groups: [string, PresenceStatus][] = [[t('Online'), PresenceStatus.ONLINE], [t('Away'), PresenceStatus.AWAY], [t('Offline'), PresenceStatus.OFFLINE]]
  const statusOf = (id: bigint) => {
    const p = s.presence.get(String(id))
    return p === PresenceStatus.ONLINE || p === PresenceStatus.AWAY ? p : PresenceStatus.OFFLINE
  }
  return (
    <aside className="members" aria-label={t('Members')}>
      <button className="back members-close" onClick={toggleMembers} aria-label={t('Close members')}>✕</button>
      {add}
      {groups.map(([label, st]) => {
        const ids = conv.memberIds.filter(id => statusOf(id) === st)
        if (!ids.length) return null
        return (
          <div key={label}>
            <div className="sec"><span>{label} — {ids.length}</span></div>
            {ids.map(id => {
              const m = s.members.get(wsId)?.get(String(id))
              const name = nameOf(s, wsId, id)
              return (
                <div key={String(id)} className={`mem${st === PresenceStatus.OFFLINE ? ' off' : ''}`}>
                  <Avatar id={id} ws={wsId} name={name} presence={st} />
                  <div><b>{name}</b>{m?.user?.isBot ? <small>APP</small> : m?.profile?.title ? <small>{m.profile.title}</small> : null}</div>
                  {canRemove && id !== s.me?.id && (
                    <button className="mem-x" title={t('Remove from the conversation')} aria-label={t('Remove {name}', { name })}
                      onClick={async () => { if (await confirmDialog({ title: t('Remove member'), body: t('Remove {name} from this conversation?', { name }), confirm: t('Remove'), danger: true })) removeMember(convId, id).catch(e => notice(errMsg(e))) }}>✕</button>
                  )}
                </div>
              )
            })}
          </div>
        )
      })}
    </aside>
  )
}

function NoWorkspace() {
  const isAdmin = useStore(s => s.serverScopes.includes('server:admin'))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  async function run(e: FormEvent<HTMLFormElement>, fn: (v: string) => Promise<void>) {
    e.preventDefault()
    const v = new FormData(e.currentTarget).get('v')?.toString().trim()
    if (!v) return
    setBusy(true); setError(undefined)
    try { await fn(v) } catch (err) { setError((err as Error).message) } finally { setBusy(false) }
  }
  return (
    <div className="center">
      <div className="card">
        <h1>{t('You are in no workspace')}</h1>
        {isAdmin && (
          <form onSubmit={e => run(e, createWorkspace)} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label>{t('New workspace name')}<input name="v" required /></label>
            <button className="primary" disabled={busy}>{t('Create')}</button>
          </form>
        )}
        <form onSubmit={e => run(e, acceptInvite)} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <label>{t('Join with an invite code')}<input name="v" required /></label>
          <button className="primary" disabled={busy}>{t('Join')}</button>
        </form>
        {error && <div className="err" role="alert">{error}</div>}
        <button className="link" onClick={() => void logout()}>{t('Sign out')}</button>
      </div>
    </div>
  )
}

/** Member search for starting a DM. */
/** Member search: pick one or more people, then act (start a DM or group, add to a conversation). */
function MemberPicker({ wsId, action, e2eeOption, exclude = [], onDone, onClose }: {
  wsId: string; action: string; e2eeOption?: boolean; exclude?: bigint[]
  onDone(userIds: bigint[], encrypted: boolean): void; onClose(): void
}) {
  const [q, setQ] = useState('')
  const [enc, setEnc] = useState(false)
  const [found, setFound] = useState<Member[]>([])
  const [picked, setPicked] = useState<bigint[]>([])
  useEffect(() => {
    let live = true
    const t = window.setTimeout(() => searchMembers(wsId, q).then(m => { if (live) setFound(m) }).catch(() => {}), 150)
    return () => { live = false; clearTimeout(t) }
  }, [q, wsId])
  const name = (id: bigint) => nameOf(getState(), wsId, id)
  const canInvite = useStore(s => hasScope(s, wsId, 'members:invite'))
  const choices = found.filter(m => m.user && !exclude.includes(m.user.id) && !picked.includes(m.user.id))
  // Only people already in the workspace can be picked: say so instead of showing an empty list.
  const nobody = !q && choices.length === 0 && picked.length === 0 && found.length > 0
  const pick = (id: bigint) => { setPicked([...picked, id]); setQ('') }
  return (
    <div className="inline-form">
      {picked.length > 0 && (
        <div className="chips">
          {picked.map(id => <button key={String(id)} className="chip" onClick={() => setPicked(picked.filter(x => x !== id))} title={t('Take out')}>{name(id)} ✕</button>)}
        </div>
      )}
      <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={t('Find by name or handle')} aria-label={t('Find members')}
        onKeyDown={e => {
          if (e.key === 'Escape') onClose()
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
            {canInvite && <> <button className="link" onClick={openInvites}>{t('Invite people')}</button></>}
          </div>
        )}
      </div>
      <div className="row-inline picker-actions">
        <button className="send" disabled={!picked.length} onClick={() => onDone(picked, enc)}>{action}{picked.length > 1 ? ` ${t('({n} people)', { n: picked.length })}` : ''}</button>
        <button className="ghost" onClick={onClose}>{t('Cancel')}</button>
      </div>
    </div>
  )
}

/** Channels of the workspace, joined or not (ListChannels / JoinChannel). */
function ChannelBrowser({ wsId }: { wsId: string }) {
  const convs = useStore(s => s.convs)
  const [q, setQ] = useState('')
  const [list, setList] = useState<Conversation[] | null>(null)
  const [error, setError] = useState<string>()
  useEffect(() => {
    let live = true
    const t = window.setTimeout(() => listChannels(wsId, q).then(l => { if (live) { setList(l); setError(undefined) } }).catch(e => live && setError(errMsg(e))), 150)
    return () => { live = false; clearTimeout(t) }
  }, [q, wsId])
  return (
    <>
      <div className="top"><BackButton /><b>{t('Browse channels')}</b><div className="tools"><ThemeButton /></div></div>
      <div className="browser">
        <input className="search-input" autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={t('Search by channel name')} aria-label={t('Search channels')} />
        {error && <div className="err">{error}</div>}
        {list?.length === 0 && <div className="empty-hint">{t('No channels')}</div>}
        {list?.map(c => {
          const joined = convs.has(String(c.id))
          return (
            <div key={String(c.id)} className="chan-row">
              <div>
                <b>{c.e2ee ? '🔒' : '#'} {c.name}</b>
                <small>{t('{n} members', { n: c.memberCount })}{c.topic ? ` · ${c.topic}` : ''}{c.archived ? ` · ${t('archived')}` : ''}</small>
              </div>
              {joined
                ? <button className="ghost" onClick={() => void selectConversation(String(c.id))}>{t('Open')}</button>
                : <button className="send" disabled={c.e2ee || c.archived} onClick={() => joinChannel(c.id).catch(e => notice(errMsg(e)))}>{t('Join')}</button>}
            </div>
          )
        })}
      </div>
    </>
  )
}
