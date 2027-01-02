import { memo, useEffect, useMemo, useState, type FormEvent } from 'react'
import { PwaUpdate } from './PwaUpdate'
import { NotificationLevel } from '../gen/orbits/v1/notify_pb'
import { PresenceStatus, Typing_Kind } from '../gen/orbits/v1/frame_pb'
import { Conversation_Kind, type Conversation, type User } from '../gen/orbits/v1/timeline_pb'
import {
  acceptInvite, createGroup, finishJoin, getState, hasScope, joinChannel, listChannels, logout,
  openSafety, openSelfChat, openSearch, openWorkspaceOnboarding, removeMember, toggleMembers,
  dmBlocked, enablePush, listApps, loadAgentChats, nameOf, notice, openBrowser, openDm, openSettings, selectConversation, selectWorkspace, sendMessage, setTopic, useStore,
  type State, useView,
} from '../store/client'
import { Avatar, BackButton, ThemeButton } from './common'
import { Icon } from './Icon'
import { platform } from '../platform'
import { splitAgentChats } from '../lib/agentChats'
import { choiceDialog, confirmDialog } from './dialog'
import { msg, t } from '../i18n'
import { Composer } from './Composer'
import { ConversationMenu } from './Manage'
import { AddPeopleDialog, CreateChannelDialog, InviteDialog, MemberPicker } from './AddPeople'
import { ProfileAvatar, ProfileTrigger } from './MemberProfile'
import { SafetyPanel } from './Safety'
import { SearchPanel } from './Search'
import { ServerNotice } from './OfficialLegal'
import { ConversationLevel, SettingsPanel } from './Settings'
import { QuoteDraft, ThreadPanel, Timeline } from './Timeline'
import { WorkspaceAvatar, WorkspaceDirectoryDialog } from './Workspaces'
import { AgentPanels } from './AgentPanels'
import { clearDownloads, Downloads } from './Downloads'

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const canCreateWorkspace = (s: State) => s.account?.openWorkspaceCreation === true || s.serverScopes.includes('server:admin')

export const isPrivateChannel = (c: Conversation) => c.kind === Conversation_Kind.GROUP && c.name !== ''
const isChannelLike = (c: Conversation) => c.kind === Conversation_Kind.CHANNEL || isPrivateChannel(c)

export function convName(s: State, c: Conversation): string {
  if (c.selfChat) return t('My chat')
  if (c.kind === Conversation_Kind.CHANNEL || c.name) return c.name
  if (!c.memberIds.length && c.memberCount > 1) return t('{n} members', { n: c.memberCount })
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
  useEffect(() => clearDownloads, [])
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openSearch() } }
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [])

  return (
    <>
      <JoinPreset />
      {workspaces.length === 0 ? <><NoWorkspace /><PwaUpdate floating /></> : (
        <div className={`app${conv ? '' : ' no-members'}${conv && thread ? ' with-thread' : ''}${conv || panel ? ' main-open' : ''}${membersOpen ? ' members-open' : ''}`}>
          <Rail />
          <Sidebar wsId={wsId} convId={convId} browsing={panel === 'browse'} />
          <main className="main">
            {conv ? <ConversationView conv={conv} />
              : panel === 'browse' && wsId ? <ChannelBrowser wsId={wsId} />
              : panel === 'settings' ? <SettingsPanel wsId={wsId} />
              : panel === 'search' ? <SearchPanel wsId={wsId} />
              : panel === 'safety' ? <SafetyPanel />
              : <div className="placeholder"><div>{t('Pick a conversation on the left')}<br /><br /><ThemeButton /></div></div>}
          </main>
          {conv && (thread && thread.convId === convId ? <ThreadPanel conv={conv} rootSeq={thread.rootSeq} /> : <MembersPanel conv={conv} />)}
        </div>
      )}
      <Downloads />
      {toast && <div className="toast" role="status">{toast}<button onClick={() => notice()} aria-label={t('Close')}>✕</button></div>}
    </>
  )
}

function Rail() {
  const workspaces = useStore(s => s.workspaces)
  const wsId = useStore(s => s.wsId)
  const convs = useStore(s => s.convs)
  const canCreate = useStore(canCreateWorkspace)
  const [discovering, setDiscovering] = useState(false)
  const unreadByWs = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of convs.values()) m.set(String(c.workspaceId), (m.get(String(c.workspaceId)) ?? 0) + c.unreadCount)
    return m
  }, [convs])
  return (
    <nav className="rail" aria-label={t('Workspaces')}>
      <div className="rail-list">
        {workspaces.map(w => {
          const id = String(w.id)
          const n = id === wsId ? 0 : unreadByWs.get(id) ?? 0
          return (
            <button key={id} className={`ws${id === wsId ? ' on' : ''}`} title={w.name} aria-label={w.name} aria-current={id === wsId || undefined} onClick={() => selectWorkspace(id)}>
              <WorkspaceAvatar name={w.name} avatarJpeg={w.avatarJpeg} />
              {n > 0 && <span className="dot">{n > 99 ? '99+' : n}</span>}
            </button>
          )
        })}
      </div>
      {canCreate && <button className="ws add" title={t('Create workspace')} aria-label={t('Create workspace')} onClick={openWorkspaceOnboarding}>+</button>}
      <button className="ws" title={t('Browse workspaces')} aria-label={t('Browse workspaces')} onClick={() => setDiscovering(true)}><Icon name="search" /></button>
      {discovering && <WorkspaceDirectoryDialog onClose={() => setDiscovering(false)} />}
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
  const canCreateChannel = hasScope(s, wsId, 'channels:create')
  const [creating, setCreating] = useState(false)
  const [dmPicking, setDmPicking] = useState(false)
  const [inviting, setInviting] = useState(false)
  const [apps, setApps] = useState<User[]>([])
  const [starting, setStarting] = useState(false)
  const directory = useStore(s => s.agentChats)
  const blocked = useStore(s => s.blocked)
  useEffect(() => {
    let live = true
    setApps([])
    if (wsId) listApps(wsId).then(a => { if (live) setApps(a) }).catch(() => {})
    const refresh = () => { if (wsId && getState().conn === 'online') void loadAgentChats(wsId) }
    window.addEventListener('focus', refresh)
    return () => { live = false; window.removeEventListener('focus', refresh) }
  }, [wsId])
  const { channels, dms, selfChat } = useMemo(() => {
    const mine = [...s.convs.values()].filter(c => String(c.workspaceId) === wsId && !c.archived)
    // ORB-45: channels showing an unread badge first; sort is stable, so each group keeps the name order
    const unread = (c: Conversation) => (c.unreadCount > 0 && String(c.id) !== convId ? 0 : 1)
    return {
      channels: mine.filter(isChannelLike).sort((a, b) => a.name.localeCompare(b.name)).sort((a, b) => unread(a) - unread(b)),
      selfChat: mine.find(c => c.selfChat),
      dms: mine.filter(c => !isChannelLike(c) && !c.selfChat).sort((a, b) => (b.lastActivityAt > a.lastActivityAt ? 1 : -1)),
    }
  }, [s.convs, wsId, convId])

  const available = directory && directory.wsId === wsId && s.conn === 'online' ? directory : undefined
  const { direct, agents, start } = splitAgentChats(dms, wsId ? s.members.get(wsId) : undefined,
    available?.ids.filter(id => !blocked.has(id)) ?? [])
  const me = s.me!
  return (
    <aside className="side">
      <header>
        <b>{ws?.name}</b>
        {wsId && hasScope(s, wsId, 'members:invite') && (
          <button className="icon-btn" onClick={() => setInviting(true)} title={t('Invite people')} aria-label={t('Invite people')}><Icon name="invite" /></button>
        )}
        {inviting && wsId && <InviteDialog wsId={wsId} onClose={() => setInviting(false)} />}
        {s.conn !== 'online' && <ConnectionStatus conn={s.conn} />}
        {(hasScope(s, wsId, 'workspace:admin') || s.serverScopes.includes('server:admin')) && (
          <button className="ghost" onClick={() => platform.openUrl(platform.appLink('/admin/'))} title={t('Admin console (new window)')}>{t('Admin')}</button>
        )}
      </header>
      <button className="search" onClick={openSearch} aria-label={t('Search')}><span><Icon name="search" /> {t('Search')}</span><kbd>Ctrl K</kbd></button>
      <div className="nav">
        <section>
          <div className="sec">
            <span>{t('Channels')}</span>
            {canCreateChannel && <button onClick={() => setCreating(!creating)} title={t('Create a channel')} aria-label={t('Create a channel')}>+</button>}
          </div>
          {creating && canCreateChannel && wsId && <CreateChannelDialog key={wsId} wsId={wsId} me={me.id}
            first={channels.length === 0} onClose={() => setCreating(false)} />}
          {channels.length === 0 && <div className="empty-hint">
            {t('You are in no channels')}
            {canCreateChannel && <button className="primary" onClick={() => setCreating(true)}>{t('Create your first channel')}</button>}
          </div>}
          {channels.map(c => <ConvItem key={String(c.id)} c={c} on={String(c.id) === convId} />)}
          <button className={`ch${browsing ? ' on' : ''}`} onClick={openBrowser}><span className="h">⌕</span><span className="nm">{t('Browse channels')}</span></button>
        </section>
        <section>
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
          {wsId && (
            <button className={`ch${selfChat && String(selfChat.id) === convId ? ' on' : ''}`} onClick={() => void openSelfChat(wsId).catch(e => notice(errMsg(e)))}>
              <Avatar id={s.me!.id} ws={wsId} name={nameOf(s, wsId, s.me!.id)} />
              <span className="nm">{t('My chat')}</span>
            </button>
          )}
          {dms.length === 0 && !start.length && !dmPicking && <div className="empty-hint">{t('No conversations')}</div>}
          {direct.map(c => <ConvItem key={String(c.id)} c={c} on={String(c.id) === convId} />)}
        </section>
        {wsId && (agents.length > 0 || start.length > 0 || available?.personal || available?.brief) && <section aria-label={t('Agent chats')}>
          <div className="sec"><span>{t('Agent chats')}</span></div>
          {available && <AgentPanels key={wsId} {...available} />}
          {agents.map(c => <ConvItem key={String(c.id)} c={c} on={String(c.id) === convId} agent />)}
          {start.map(id => {
            const name = nameOf(s, wsId, id)
            return <button key={String(id)} className="ch" disabled={starting} onClick={() => {
              setStarting(true)
              void openDm(wsId, id, false).catch(e => notice(errMsg(e))).finally(() => setStarting(false))
            }}>
              <Avatar id={id} ws={wsId} name={name} />
              <span className="nm">{name}</span><span className="tag">AGENT</span>
            </button>
          })}
        </section>}
        {apps.length > 0 && wsId && <section>
          <div className="sec"><span>{t('Apps')}</span></div>
          {apps.map(u => (
            // Bots cannot read E2EE conversations: always the plain DM.
            <button key={String(u.id)} className="ch" onClick={() => void openDm(wsId, u.id, false).catch(e => notice(errMsg(e)))}>
              <Avatar id={u.id} ws={wsId} name={u.displayName || u.handle} />
              <span className="nm">{u.displayName || u.handle}</span>
            </button>
          ))}
        </section>}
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
      <PwaUpdate />
      <ServerNotice more />
      <div className="me">
        <ProfileAvatar id={me.id} ws={wsId} name={nameOf(s, wsId, me.id)} presence={s.conn === 'online' ? PresenceStatus.ONLINE : PresenceStatus.OFFLINE} />
        <div><ProfileTrigger wsId={wsId} id={me.id} name={nameOf(s, wsId, me.id)} /><small>@{me.handle}</small></div>
        <div className="ic">
          <button onClick={openSettings} title={t('Settings')} aria-label={t('Settings')}><Icon name="settings" /></button>
          <button onClick={() => void logout()} title={t('Sign out')} aria-label={t('Sign out')}>⎋</button>
        </div>
      </div>
    </aside>
  )
}

/** Quiet for a moment: most reconnects finish before anyone needs to know. */
function ConnectionStatus({ conn }: { conn: State['conn'] }) {
  const [shown, show] = useState(false)
  useEffect(() => { const timer = window.setTimeout(() => show(true), 2000); return () => clearTimeout(timer) }, [])
  return shown && <span className={`conn ${conn}`}>{conn === 'connecting' ? t('Connecting…') : t('Offline')}</span>
}

/** ORB-54: right after joining a workspace, pick how loudly it notifies (saved as the workspace default). */
function JoinPreset() {
  const wsId = useStore(s => s.joinedWorkspace)
  useEffect(() => {
    if (!wsId) return
    const name = getState().workspaces.find(w => String(w.id) === wsId)?.name ?? ''
    const choices: [NotificationLevel, string][] = [
      [NotificationLevel.ALL, t('All messages')], [NotificationLevel.MENTIONS, t('Mentions and DMs')],
      [NotificationLevel.DMS_ONLY, t('DMs only')], [NotificationLevel.NOTHING, t('Mute')],
    ]
    choiceDialog({ title: t('Notifications for {name}', { name }), confirm: t('Save'), value: String(NotificationLevel.MENTIONS),
      choices: choices.map(([value, label]) => ({ value: String(value), label })) })
      .then(v => finishJoin(wsId, v === null ? null : Number(v) as NotificationLevel))
      .catch(e => notice(errMsg(e)))
  }, [wsId])
  return null
}

const ConvItem = memo(function ConvItem({ c, on, agent }: { c: Conversation; on: boolean; agent?: boolean }) {
  const s = useView()
  const unread = c.unreadCount > 0 && !on
  const other = c.kind === Conversation_Kind.DM ? c.memberIds.find(id => id !== s.me?.id) : undefined
  const presence = useStore(st => (other ? st.presence.get(String(other)) : undefined))
  const name = convName(s, c)
  return (
    <button className={`ch${on ? ' on' : ''}${unread ? ' unread' : ''}`} onClick={() => void selectConversation(String(c.id))}>
      {isChannelLike(c)
        ? (isPrivateChannel(c) && !c.e2ee
          ? <span className="h" role="img" aria-label={t('Private channel')} title={t('Private channel')}><Icon name="lock" /></span>
          : <span className="h">{c.e2ee ? '🔒' : '#'}</span>)
        : <Avatar id={other ?? -c.id} ws={other ? String(c.workspaceId) : undefined} name={name} presence={other ? presence ?? PresenceStatus.OFFLINE : undefined} />}
      <span className="nm">{c.e2ee && !isChannelLike(c) ? '🔒 ' : ''}{name}</span>
      {agent && <span className="tag">AGENT</span>}
      {c.mentionCount > 0 && !on ? <span className="n">{c.mentionCount}</span>
        : unread ? <span className="n">{c.unreadCount > 99 ? '99+' : c.unreadCount}</span>
        : c.e2ee ? <span className="lock">E2EE</span> : null}
    </button>
  )
})

function ConversationView({ conv }: { conv: Conversation }) {
  useStore(s => s.e2eeBlocked)
  const waiting = useStore(s => s.e2eeWaiting.includes(String(conv.id)))
  const blocked = useStore(s => dmBlocked(conv, s.blocked))
  const s = useView()
  const id = String(conv.id)
  const wsId = String(conv.workspaceId)
  const name = convName(s, conv)
  const label = conv.e2ee ? `🔒 ${name}` : conv.kind === Conversation_Kind.CHANNEL ? `# ${name}` : name
  const isPrivate = isPrivateChannel(conv)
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
        <b>{isPrivate && !conv.e2ee && <span className="private-mark" role="img" aria-label={t('Private channel')} title={t('Private channel')}><Icon name="lock" /> </span>}{label}</b>
        {editingTopic ? (
          <form className="topic-form" onSubmit={onTopic}>
            <input name="topic" defaultValue={conv.topic} autoFocus placeholder={t('Topic')} aria-label={t('Topic')}
              onKeyDown={e => e.key === 'Escape' && setEditingTopic(false)} onBlur={() => setEditingTopic(false)} />
          </form>
        ) : (
          <button className="topic" onClick={() => setEditingTopic(true)} title={t('Edit the topic')}>{conv.topic || t('Add a topic')}</button>
        )}
        <div className="tools">
          <button className="members-btn" onClick={toggleMembers} title={t('Members')} aria-label={t('{n} members', { n: conv.memberCount })}><Icon name="members" /> {conv.memberCount}</button>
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
                {t('🔐 Check the safety number and approve this device from another device or ask a conversation member to approve it. After approval, this device can read new messages and send messages. Earlier messages are not transferred.')}{' '}
                <button className="link" onClick={() => openSafety(id)}>{t('Show my safety number')}</button>
              </div>
            )}
            <Timeline key={id} conv={conv} />
            <TypingLine convId={id} wsId={String(conv.workspaceId)} />
            {!blocked && <QuoteDraft convId={id} wsId={wsId} />}
            {blocked ? <div className="e2ee-wait">{t('Direct messaging is unavailable')}</div>
              : <Composer key={`c${id}`} convId={id} wsId={wsId} placeholder={t('Message {name}', { name: label })} disabled={conv.archived || waiting}
                encrypted={conv.e2ee} onSubmit={(text, picks, atts) => void sendMessage(id, text, picks, undefined, atts)} />}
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
  const blocked = useStore(s => s.blocked)
  const list = users ? [...users].filter(([u]) => !blocked.has(BigInt(u))).map(([u, t]) => ({ name: nameOf(getState(), wsId, BigInt(u)), kind: t.kind })) : []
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
  const add = !isDm && !conv.selfChat && (
    <>
      <button className="ch" onClick={() => setAdding(true)}><span className="h">+</span><span className="nm">{t('Add members')}</span></button>
      {adding && <AddPeopleDialog conv={conv} onClose={() => setAdding(false)} />}
    </>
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
                  <ProfileAvatar id={id} ws={wsId} name={name} presence={st} encrypted={conv.e2ee} />
                  <div><ProfileTrigger wsId={wsId} id={id} name={name} encrypted={conv.e2ee} />{m?.user?.isBot ? <small>{m.user.isAgent ? 'AGENT' : 'APP'}</small> : m?.profile?.title ? <small>{m.profile.title}</small> : null}</div>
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
  const canCreate = useStore(canCreateWorkspace)
  const [discovering, setDiscovering] = useState(false)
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
        <button className="primary" onClick={() => setDiscovering(true)}>{t('Browse workspaces')}</button>
        {canCreate && <button className="primary" onClick={openWorkspaceOnboarding}>{t('Create workspace')}</button>}
        {discovering && <WorkspaceDirectoryDialog onClose={() => setDiscovering(false)} />}
        <form onSubmit={e => run(e, acceptInvite)} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <label>{t('Join with an invite code')}<input name="v" required /></label>
          <button className="primary" disabled={busy}>{t('Join')}</button>
        </form>
        {error && <div className="err" role="alert">{error}</div>}
        <ServerNotice />
        <button className="link" onClick={() => void logout()}>{t('Sign out')}</button>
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
