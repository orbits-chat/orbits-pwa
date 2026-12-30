import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { create } from '@bufbuild/protobuf'
import { ReportButton } from './Reports'
import { Button_Style, ContentSchema, Membership_Change, MessageStyle, type Block, type Content, type Conversation, type Event } from '../gen/orbits/v1/timeline_pb'
import { foldAll, visiblePosts, type Msg } from '../lib/fold'
import { formatSize } from '../lib/media'
import { splitMentions, type Pick } from '../lib/text'
import { platform } from '../platform'
import {
  BATCH_READ_MEMBERS, flushBatchedRead, clearQuote, closeThread, deleteMessage, discardSend, dmBlocked, editMessage, getState, hasScope, invokeAction, leaveJump, loadOlder,
  loadOlderInJump, markRead, markThreadRead, messageLink, moderateMessage, nameOf, notice, openMessage, openThread, quoteMessage, react, retrySend,
  sendMessage, stopStream, threadKey, useStore, type State, type Stream,
} from '../store/client'
import type { OutboxItem } from '../store/db'
import { Avatar, formatDay, formatTime } from './common'
import { Icon } from './Icon'
import { Attachments } from './Attachments'
import { Composer } from './Composer'
import { MessageText } from './Message'
import { ProfileAvatar, ProfileTrigger } from './MemberProfile'
import { LinkThumbnail } from './LinkThumbnail'
import { confirmDialog, promptDialog } from './dialog'
import { t } from '../i18n'

type Folded = ReturnType<typeof foldAll>
const foldCache = new WeakMap<Map<string, Event>, Folded>()
function folded(events: Map<string, Event>): Folded {
  let v = foldCache.get(events)
  if (!v) foldCache.set(events, (v = foldAll(events.values())))
  return v
}

const GROUP_MS = 5n * 60_000n
const QUICK = ['👍', '❤️', '😂', '🎉', '👀', '🙏', '🔥', '✅']

interface Ctx { convId: string; wsId: string; meId?: bigint; canModerate: boolean; encrypted: boolean; inThread?: boolean; threadRoot?: bigint }

function canModerateIn(s: State, wsId: string) {
  return s.workspaces.some(w => String(w.id) === wsId && w.moderatorDeletionEnabled) && hasScope(s, wsId, 'messages:moderate')
}

export function Timeline({ conv }: { conv: Conversation }) {
  const id = String(conv.id)
  const wsId = String(conv.workspaceId)
  const tl = useStore(s => s.timelines.get(id))
  const outbox = useStore(s => s.outbox)
  const me = useStore(s => s.me)
  const canModerate = useStore(s => canModerateIn(s, wsId))
  useStore(s => s.members) // re-render when names change
  const pending = useMemo(() => outbox.filter(o => o.convId === id && (o.kind ?? 'message') === 'message' && !o.threadRootSeq), [outbox, id])
  const streams = useStore(s => s.streams)
  const blocked = useStore(s => s.blocked)
  const live = useMemo(() => [...streams.values()].filter(st => st.convId === id && st.threadRootSeq === 0n && !blocked.has(st.senderId)), [streams, id, blocked])
  const jump = useStore(s => (s.jump?.convId === id ? s.jump : undefined))
  const past = jump?.events // a window of older history, apart from the held timeline
  const events = past ?? tl?.events
  const msgs = useMemo(() => events ? visiblePosts(folded(events), blocked).top : [], [events, blocked])
  const name = (uid: bigint) => nameOf(getState(), wsId, uid)
  const ctx = useMemo<Ctx>(() => ({ convId: id, wsId, meId: me?.id, canModerate, encrypted: conv.e2ee }), [id, wsId, me?.id, canModerate, conv.e2ee])

  const feed = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const prevHeight = useRef(0)
  const prevOldest = useRef<bigint>(0n)

  const tryRead = useCallback(() => {
    if (atBottom.current && !getState().jump?.events && platform.isActive()) markRead(id)
  }, [id])

  // keep the view pinned to the bottom when new messages arrive; keep position when older ones are prepended
  useLayoutEffect(() => {
    const el = feed.current
    if (!el) return
    const oldest = past ? jump!.oldest : tl?.oldest ?? 0n
    if (prevOldest.current !== 0n && oldest < prevOldest.current) {
      el.scrollTop += el.scrollHeight - prevHeight.current
    } else if (atBottom.current && !jump) {
      el.scrollTop = el.scrollHeight
    }
    prevHeight.current = el.scrollHeight
    prevOldest.current = oldest
  })

  // jumping to a message: center it and flash it
  useLayoutEffect(() => {
    if (!jump || jump.loading) return
    const row = feed.current?.querySelector<HTMLElement>(`[data-seq="${jump.seq}"]`)
    if (!row) return
    atBottom.current = false
    row.scrollIntoView({ block: 'center' })
    row.classList.remove('flash')
    void row.offsetWidth // restart the animation
    row.classList.add('flash')
  }, [jump?.flash, jump?.loading, msgs.length]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { atBottom.current = true; prevOldest.current = 0n }, [id])
  const online = useStore(s => s.conn === 'online')
  const waiting = useStore(s => s.e2eeWaiting.includes(id))
  useEffect(() => () => flushBatchedRead(id), [id])
  useEffect(() => { tryRead() }, [tryRead, conv.lastSeq, conv.memberCount, tl?.cursor, online, waiting])
  useEffect(() => platform.onActiveChange(a => { if (a) tryRead() }), [tryRead])

  function onScroll() {
    const el = feed.current!
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
    prevHeight.current = el.scrollHeight
    if (el.scrollTop < 300) void (past ? loadOlderInJump() : loadOlder(id))
    if (jump && !past && atBottom.current) leaveJump()
    tryRead()
  }

  // Each member's receipt belongs to the newest visible message they've read (CG 10).
  const readAt = useMemo(() => {
    const out = new Map<bigint, string>() // message seq -> comma-joined user ids
    if (past || conv.memberCount >= BATCH_READ_MEMBERS) return out
    const seqs = msgs.filter(m => !m.system).map(m => m.seq)
    for (const [uid, last] of Object.entries(conv.memberLastReadSeq)) {
      if (BigInt(uid) === me?.id || blocked.has(BigInt(uid))) continue
      let at: bigint | undefined
      for (let i = seqs.length - 1; i >= 0; i--) if (seqs[i] <= last) { at = seqs[i]; break }
      if (at !== undefined) out.set(at, out.has(at) ? `${out.get(at)},${uid}` : uid)
    }
    return out
  }, [conv.memberLastReadSeq, conv.memberCount, msgs, me?.id, past, blocked])

  const rows: React.ReactNode[] = []
  let prev: Msg | undefined
  let lastDay = ''
  for (const m of msgs) {
    const day = formatDay(m.createdAt)
    if (day !== lastDay) { rows.push(<div className="day" key={`d${m.seq}`}>{day}</div>); prev = undefined; lastDay = day }
    if (m.system) {
      rows.push(<div className="sys" key={String(m.seq)}>{systemLine(m, name)}</div>)
      prev = undefined
      continue
    }
    if (blocked.has(m.senderId)) {
      rows.push(<BlockedRoot key={String(m.seq)} root={m} convId={id} />)
      prev = undefined
      continue
    }
    const cont = !!prev && prev.senderId === m.senderId && m.createdAt - prev.createdAt < GROUP_MS
    rows.push(<MessageRow key={String(m.seq)} m={m} cont={cont} ctx={ctx} readers={readAt.get(m.seq)} />)
    prev = m
  }

  return (
    <div className={`feed timeline-feed${conv.messageStyle === MessageStyle.BUBBLES ? ' bubbles' : ''}`} ref={feed} onScroll={onScroll} role="log" aria-live="polite">
      {(past ? !jump!.hasMore && !jump!.loading : tl && !tl.hasMore) && <div className="feed-top">{t('This is the start of the conversation')}</div>}
      {(past ? jump!.loading : tl?.loading) && <div className="feed-top">{t('Loading…')}</div>}
      {rows}
      {!past && live.map(st => <StreamRow key={String(st.streamId)} st={st} wsId={wsId} />)}
      {!past && pending.map(o => <PendingRow key={o.id} item={o} me={me ? { id: me.id, name: name(me.id), ws: wsId } : undefined} />)}
      {past && (
        <div className="jump-bar">
          <span>{t('You are viewing older messages')}</span>
          <button className="send" onClick={leaveJump}>{t('Jump to the newest ↓')}</button>
        </div>
      )}
    </div>
  )
}

function botTag(s: State, wsId: string, uid: bigint) {
  const user = s.members.get(wsId)?.get(String(uid))?.user
  return user?.isBot && <span className="tag">{user.isAgent ? 'AGENT' : 'APP'}</span>
}

/** A live agent reply (CG 14): deltas appended as they come, with a Stop button. */
function StreamRow({ st, wsId }: { st: Stream; wsId: string }) {
  useStore(s => s.members)
  const name = nameOf(getState(), wsId, st.senderId)
  return (
    <div className="msg streaming" aria-busy={!st.ended}>
      <ProfileAvatar id={st.senderId} ws={wsId} name={name} />
      <div className="msg-main">
        <div className="who">
          <ProfileTrigger wsId={wsId} id={st.senderId} name={name} />{botTag(getState(), wsId, st.senderId)}
          {!st.ended && <button className="ghost stop" onClick={() => void stopStream(st)}>{t('■ Stop')}</button>}
        </div>
        <div className="body">
          {st.text && <MessageText content={create(ContentSchema, { text: st.text })} nameOf={() => ''} />}
          {!st.ended && <span className="caret" aria-hidden />}
          {st.ended === 'died' && <span className="edited">{t('⚠ The reply was interrupted')}</span>}
          {st.ended === 'stopped' && <span className="edited">{t('Stopped')}</span>}
        </div>
      </div>
    </div>
  )
}

/** A bot's buttons and selects under its message. A click sends ActionInvoked; the bot then edits the message. */
function Blocks({ blocks, ctx, seq }: { blocks: Block[]; ctx: Ctx; seq: bigint }) {
  const [sent, setSent] = useState<string>()
  if (blocks.length === 0) return null
  const fire = (actionId: string, value: string) => { setSent(actionId); void invokeAction(ctx.convId, seq, actionId, value) }
  return (
    <div className="blocks">
      {blocks.map((b, i) => {
        if (b.kind.case === 'button') {
          const v = b.kind.value
          const style = v.style === Button_Style.PRIMARY ? ' primary-btn' : v.style === Button_Style.DANGER ? ' danger-btn' : ''
          return <button key={i} className={`blk${style}`} disabled={!!sent} onClick={() => fire(v.actionId, v.value)}>{v.label}</button>
        }
        if (b.kind.case === 'select') {
          const v = b.kind.value
          return (
            <select key={i} className="blk" disabled={!!sent} defaultValue="" aria-label={v.placeholder || t('Choose')}
              onChange={e => e.target.value && fire(v.actionId, e.target.value)}>
              <option value="" disabled>{v.placeholder || t('Choose…')}</option>
              {v.options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          )
        }
        return null // unknown block kinds are skipped (CG 1)
      })}
    </div>
  )
}

/** Picks for editing: the mentions already in the message, labelled by the text they cover. */
function picksOf(m: Msg): Pick[] {
  if (!m.content) return []
  return splitMentions(m.content.text, m.content.mentions).flatMap((s): Pick[] => {
    if (!('mention' in s)) return []
    const t = s.mention.target
    return t.case === 'userId' || t.case === 'channelId' ? [{ label: s.text, target: { case: t.case, value: t.value } }]
      : t.case === 'channel' || t.case === 'here' ? [{ label: s.text, target: { case: t.case, value: true as const } }] : []
  })
}

const reactionsKey = (m: Msg) => [...m.reactions].map(([e, u]) => `${e}:${[...u].sort().join(',')}`).join(';')

/** fold() makes new Msg objects on every change: compare what a row shows, so unchanged rows skip rendering. */
type RowProps = { m: Msg; cont: boolean; ctx: Ctx; readers?: string }
function sameRow(a: RowProps, b: RowProps) {
  const x = a.m, y = b.m
  return a.cont === b.cont && a.ctx === b.ctx && a.readers === b.readers && x.seq === y.seq && x.content === y.content && x.edited === y.edited &&
    x.deleted === y.deleted && x.moderationReason === y.moderationReason && x.undecryptable === y.undecryptable && x.replyCount === y.replyCount &&
    x.lastReplyAt === y.lastReplyAt && reactionsKey(x) === reactionsKey(y)
}

const MessageRow = memo(function MessageRow({ m, cont, ctx, readers }: { m: Msg; cont: boolean; ctx: Ctx; readers?: string }) {
  const [editing, setEditing] = useState(false)
  const [picker, setPicker] = useState(false)
  const reactButton = useRef<HTMLButtonElement>(null)
  const [tapped, setTapped] = useState(false) // touch screens have no hover: a tap shows the actions
  useStore(s => s.members)
  // ORB-43: only a status the server reported on a live connection; unknown or stale shows no dot, never "online"
  const presence = useStore(s => (!cont && s.conn === 'online' ? s.presence.get(String(m.senderId)) : undefined))
  const name = (uid: bigint) => nameOf(getState(), ctx.wsId, uid)
  const mine = m.senderId === ctx.meId
  const mentioned = m.content?.mentions.some(x => x.target.case === 'userId' && x.target.value === ctx.meId)
  const alive = !m.deleted && !!m.content
  const readerIds = readers?.split(',') ?? []
  const readLabel = readerIds.length ? t('Read by {names}', { names: readerIds.map(u => name(BigInt(u))).join(', ') }) : undefined

  function closePicker() {
    setPicker(false)
    reactButton.current?.focus()
  }

  function toggle(emoji: string) {
    const users = m.reactions.get(emoji)
    void react(ctx.convId, m.seq, emoji, !!ctx.meId && !!users?.has(String(ctx.meId)))
    if (picker) closePicker()
  }

  return (
    <div className={`msg${cont ? ' cont' : ''}${mine ? ' mine' : ''}${mentioned ? ' hl' : ''}${tapped ? ' tapped' : ''}`} data-seq={String(m.seq)}
      tabIndex={alive && !editing ? 0 : undefined} onClick={e => { if (!(e.target as HTMLElement).closest('button, a, select, textarea, input')) setTapped(!tapped) }}>
      {cont ? <span className="gut">{formatTime(m.createdAt, true)}</span> : <ProfileAvatar id={m.senderId} ws={ctx.wsId} name={name(m.senderId)} presence={presence} encrypted={ctx.encrypted} />}
      <div className="msg-main">
        {!cont && (
          <div className="who">
            <ProfileTrigger wsId={ctx.wsId} id={m.senderId} name={name(m.senderId)} encrypted={ctx.encrypted} />{botTag(getState(), ctx.wsId, m.senderId)}<time>{formatTime(m.createdAt)}</time>
          </div>
        )}
        {m.replyToSeq && !editing && <QuotedMessage convId={ctx.convId} wsId={ctx.wsId} seq={m.replyToSeq} />}
        {editing && m.content ? (
          <Composer
            convId={ctx.convId} wsId={ctx.wsId} placeholder={t('Edit message')} submitLabel={t('Save')}
            initial={{ text: m.content.text, picks: picksOf(m) }}
            onSubmit={(text, picks) => { void editMessage(ctx.convId, m.seq, text, picks); setEditing(false) }}
            onCancel={() => setEditing(false)}
          />
        ) : alive && !m.edited && !m.content!.text.trim() ? null /* images or files only: no empty body (or bubble) above them */ : (
          <div className="body">
            {alive ? <MessageText content={m.content!} nameOf={name} wsId={ctx.wsId} encrypted={ctx.encrypted} />
              : m.moderationReason ? <span className="del">{t('Deleted by a moderator')} · {m.moderationReason}</span>
              : !m.deleted && m.undecryptable ? <span className="del">{t('🔒 An encrypted message this device cannot read')}</span>
              : <span className="del">{t('This message was deleted')}</span>}
            {m.edited && alive && <span className="edited">{t('(edited)')}</span>}
          </div>
        )}
        {alive && !editing && !ctx.encrypted && <LinkThumbnail text={m.content!.text} convId={ctx.convId} />}
        {alive && <Attachments list={m.content!.attachments} />}
        {alive && !editing && <Blocks key={m.edited ? 'e' : 'o'} blocks={m.content!.blocks} ctx={ctx} seq={m.seq} />}
        {alive && m.reactions.size > 0 && (
          <div className="reacts">
            {[...m.reactions].map(([emoji, users]) => (
              <button key={emoji} className={`re${ctx.meId && users.has(String(ctx.meId)) ? ' mine' : ''}`}
                title={[...users].map(u => name(BigInt(u))).join(', ')} onClick={() => toggle(emoji)}>
                {emoji} {users.size}
              </button>
            ))}
          </div>
        )}
        {m.replyCount > 0 && !ctx.inThread && (
          <button className="thread" onClick={() => void openThread(ctx.convId, m.seq)}>
            <Icon name="thread" /> {t('{n} replies', { n: m.replyCount })} <span>· {t('last reply {time}', { time: formatTime(m.lastReplyAt) })}</span>
          </button>
        )}
      </div>
      {readLabel && (
        <div className="read-heads" role="img" aria-label={readLabel}>
          {readerIds.slice(0, 2).map(u => <span key={u} title={t('{name} read this', { name: name(BigInt(u)) })}><Avatar id={BigInt(u)} ws={ctx.wsId} name={name(BigInt(u))} /></span>)}
          {readerIds.length > 2 && <span className="read-more" title={readLabel}>+{readerIds.length - 2}</span>}
        </div>
      )}
      {alive && !editing && (
        <div className={`acts${picker ? ' open' : ''}`} onKeyDown={e => { if (picker && e.key === 'Escape') closePicker() }}>
          <button ref={reactButton} className="react-trigger" onClick={() => setPicker(!picker)} title={t('React')} aria-label={t('React')} aria-expanded={picker}><Icon name="reaction" /></button>
          {picker && <div className="quick">{QUICK.map(e => <button key={e} onClick={() => toggle(e)} aria-label={t('React with {emoji}', { emoji: e })}>{e}</button>)}</div>}
          {!ctx.inThread && <button onClick={() => void openThread(ctx.convId, m.seq)} title={t('Reply in thread')} aria-label={t('Reply in thread')}><Icon name="thread" /></button>}
          <button onClick={() => quoteMessage(ctx.convId, m.seq, ctx.threadRoot)} title={t('Quote')} aria-label={t('Quote')}><Icon name="quote" /></button>
          <button onClick={() => void copyMessageLink(ctx.convId, m.seq, ctx.threadRoot)} title={t('Copy link')} aria-label={t('Copy link')}><Icon name="link" /></button>
          {mine && <button onClick={() => setEditing(true)} title={t('Edit')} aria-label={t('Edit')}><Icon name="edit" /></button>}
          {mine && (
            <button onClick={async () => { if (await confirmDialog({ title: t('Delete message'), body: t('Delete this message? This cannot be undone.'), confirm: t('Delete'), danger: true })) void deleteMessage(ctx.convId, m.seq) }} title={t('Delete')} aria-label={t('Delete')}><Icon name="delete" /></button>
          )}
          {!mine && !ctx.encrypted && <ReportButton userId={m.senderId} message={{ conversationId: BigInt(ctx.convId), seq: m.seq }} />}
          {!mine && ctx.canModerate && (
            <button onClick={async () => {
              const reason = await promptDialog({ title: t('Delete as moderator'), label: t('Removal reason'),
                body: t('The reason will be visible to everyone in this conversation.'), confirm: t('Delete'), danger: true, maxLength: 240 })
              if (reason) void moderateMessage(ctx.convId, m.seq, reason)
            }} title={t('Delete as moderator')} aria-label={t('Delete as moderator')}><Icon name="delete" /></button>
          )}
        </div>
      )}
    </div>
  )
}, sameRow)

async function copyMessageLink(convId: string, seq: bigint, thread?: bigint) {
  try { await navigator.clipboard.writeText(messageLink(convId, seq, thread)); notice(t('Link copied')) }
  catch { notice(t('Could not copy the link')) }
}

/** The raw event at seq, wherever this tab holds it (timeline, a jump window or a thread). */
function heldEvent(s: State, convId: string, seq: bigint): Event | undefined {
  const k = String(seq)
  const found = s.timelines.get(convId)?.events.get(k) ?? (s.jump?.convId === convId ? s.jump.events?.get(k) : undefined)
  if (found) return found
  for (const [thread, events] of s.threadEvents) if (thread.startsWith(`${convId}:`) && events.has(k)) return events.get(k)
  return undefined
}

/** A short line for a quoted message: its text, else its first attachment's name. */
function snippet(c?: Content): string {
  const text = c?.text.replace(/\s+/g, ' ').trim()
  return text ? (text.length > 140 ? `${text.slice(0, 140)}…` : text) : c?.attachments[0]?.name ?? ''
}

/**
 * What a held message shows now, as one string so the store selector stays stable: "" = not held here,
 * "\u0000" = deleted, else "<sender id>\u0000<latest text>".
 */
function quoteLine(s: State, convId: string, seq: bigint): string {
  const e = heldEvent(s, convId, seq)
  if (!e) return ''
  if (e.body.case !== 'plain' || e.body.value.kind.case !== 'message') return '\u0000'
  let content = e.body.value.kind.value.content, latest = 0n
  const held = [s.timelines.get(convId)?.events, s.jump?.convId === convId ? s.jump.events : undefined,
    ...[...s.threadEvents].filter(([k]) => k.startsWith(`${convId}:`)).map(([, v]) => v)]
  for (const events of held) for (const x of events?.values() ?? []) {
    if (x.senderId !== e.senderId || x.body.case !== 'plain') continue
    const k = x.body.value.kind
    if (k.case === 'delete' && k.value.targetSeq === seq) return '\u0000'
    if (k.case === 'edit' && k.value.targetSeq === seq && x.seq > latest) { latest = x.seq; content = k.value.content }
  }
  return `${e.senderId}\u0000${snippet(content)}`
}

/** ORB-49: the quoted message above a reply; it opens the original. */
function QuotedMessage({ convId, wsId, seq }: { convId: string; wsId: string; seq: bigint }) {
  const line = useStore(s => quoteLine(s, convId, seq))
  const root = useStore(s => {
    const e = heldEvent(s, convId, seq)
    return e?.body.case === 'plain' && e.body.value.kind.case === 'message' ? e.body.value.kind.value.threadRootSeq : 0n
  })
  useStore(s => s.members)
  const thread = root ? String(root) : undefined
  const [sender, latest] = line.split('\u0000')
  const who = sender ? nameOf(getState(), wsId, BigInt(sender)) : undefined
  const text = !line ? t('Original message') : !sender ? t('This message was deleted') : latest
  return (
    <button className="quote" onClick={() => void openMessage({ convId, seq: String(seq), thread })} aria-label={t('Go to the quoted message')}>
      {who && <b>{who}</b>}<span>{text}</span>
    </button>
  )
}

/** ORB-49: what the next message here quotes, with a way to drop it. */
export function QuoteDraft({ convId, wsId, thread }: { convId: string; wsId: string; thread?: bigint }) {
  const q = useStore(s => s.quoting)
  const line = useStore(s => (q ? quoteLine(s, q.convId, BigInt(q.seq)) : ''))
  if (!q || q.convId !== convId || q.thread !== (thread ? String(thread) : undefined)) return null
  const [sender, latest] = line.split('\u0000')
  const who = sender ? nameOf(getState(), wsId, BigInt(sender)) : ''
  return (
    <div className="quote-draft" role="status">
      <Icon name="quote" /><span>{t('Quoting {name}', { name: who })}{latest ? `: ${latest}` : ''}</span>
      <button onClick={clearQuote} aria-label={t('Stop quoting')} title={t('Stop quoting')}>✕</button>
    </div>
  )
}

function PendingRow({ item, me }: { item: OutboxItem; me?: { id: bigint; name: string; ws?: string } }) {
  const failed = item.state === 'failed'
  return (
    <div className={`msg ${failed ? 'failed' : 'pending'}`}>
      {me && <Avatar id={me.id} ws={me.ws} name={me.name} />}
      <div className="msg-main">
        <div className="who">
          <b>{me?.name}</b>
          <span className="send-state">
            {failed ? (
              <>{t('Could not send')}{item.error ? `: ${item.error}` : ''} <button onClick={() => retrySend(item.id)}>{t('Retry')}</button><button onClick={() => discardSend(item.id)}>{t('Delete')}</button></>
            ) : item.state === 'sent' ? t('Sent') : t('Sending…')}
          </span>
        </div>
        {item.text && <div className="body">{item.text}</div>}
        {item.attachments?.map(a => <div key={a.uploadId} className="file pending-file"><span className="fi">📎</span><span className="file-meta"><b>{a.name}</b><small>{formatSize(a.size)}</small></span></div>)}
      </div>
    </div>
  )
}

function systemLine(m: Msg, name: (id: bigint) => string) {
  const s = m.system!
  const who = name(s.userId)
  switch (s.change) {
    case Membership_Change.JOINED: return t('{name} joined', { name: who })
    case Membership_Change.LEFT: return t('{name} left', { name: who })
    case Membership_Change.REMOVED: return t('{actor} removed {name}', { actor: name(s.actorId), name: who })
    default: return ''
  }
}

function BlockedRoot({ root, convId }: { root: Msg; convId?: string }) {
  return <div className="sys" data-seq={String(root.seq)}>
    {t('Message from a blocked user')}{convId && <> <button className="thread" onClick={() => void openThread(convId, root.seq)}>
      {t('{n} replies', { n: root.replyCount })}
    </button></>}
  </div>
}

/** Right-hand thread panel: the root, its replies, and a reply composer (CG 7). */
export function ThreadPanel({ conv, rootSeq }: { conv: Conversation; rootSeq: bigint }) {
  const convId = String(conv.id)
  const wsId = String(conv.workspaceId)
  const tl = useStore(s => s.timelines.get(convId))
  const extra = useStore(s => s.threadEvents.get(threadKey(convId, rootSeq)))
  const outbox = useStore(s => s.outbox)
  const me = useStore(s => s.me)
  const canModerate = useStore(s => canModerateIn(s, wsId))
  const ctx = useMemo<Ctx>(() => ({ convId, wsId, meId: me?.id, canModerate, encrypted: conv.e2ee, inThread: true, threadRoot: rootSeq }), [convId, wsId, me?.id, canModerate, conv.e2ee, rootSeq])
  const events = useMemo(() => new Map([...(extra ?? []), ...(tl?.events ?? [])]), [tl?.events, extra])
  const blocked = useStore(s => s.blocked)
  const f = useMemo(() => visiblePosts(folded(events), blocked), [events, blocked])
  const root = f.bySeq.get(rootSeq)
  const replies = f.threads.get(String(rootSeq)) ?? []
  const shownRoot = f.top.find(m => m.seq === rootSeq)
  const pending = outbox.filter(o => o.convId === convId && o.threadRootSeq === String(rootSeq) && (o.kind ?? 'message') === 'message')
  const streams = useStore(s => s.streams)
  const live = [...streams.values()].filter(st => st.convId === convId && st.threadRootSeq === rootSeq && !blocked.has(st.senderId))
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }) }, [replies.length, pending.length, live.map(l => l.text.length).join()])
  // the panel always shows the newest reply: reading it reads the thread (ORB-44)
  const newest = replies.reduce((max, r) => (r.seq > max ? r.seq : max), rootSeq)
  useEffect(() => {
    if (!root) return
    const read = () => markThreadRead(convId, rootSeq, newest)
    read()
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  }, [convId, rootSeq, newest, !root])

  return (
    <aside className="thread-panel" aria-label={t('Thread')}>
      <div className="top"><b>{t('Thread')}</b><div className="tools"><button onClick={closeThread} aria-label={t('Close the thread')}><Icon name="close" /></button></div></div>
      <div className={`feed${conv.messageStyle === MessageStyle.BUBBLES ? ' bubbles' : ''}`}>
        {!root && <div className="feed-top">{t('Loading…')}</div>}
        {root && blocked.has(root.senderId) ? <BlockedRoot root={root} /> : shownRoot && <MessageRow m={shownRoot} cont={false} ctx={ctx} />}
        {replies.length > 0 && <div className="day">{t('{n} replies', { n: replies.length })}</div>}
        {replies.map((r, i) => (
          <MessageRow key={String(r.seq)} m={r} ctx={ctx}
            cont={i > 0 && replies[i - 1].senderId === r.senderId && r.createdAt - replies[i - 1].createdAt < GROUP_MS} />
        ))}
        {live.map(st => <StreamRow key={String(st.streamId)} st={st} wsId={wsId} />)}
        {pending.map(o => <PendingRow key={o.id} item={o} me={me ? { id: me.id, name: nameOf(getState(), wsId, me.id), ws: wsId } : undefined} />)}
        <div ref={end} />
      </div>
      <QuoteDraft convId={convId} wsId={wsId} thread={rootSeq} />
      <Composer key={`t${convId}:${rootSeq}`} threadRoot={rootSeq} convId={convId} wsId={wsId} placeholder={t('Reply in the thread')} disabled={conv.archived || dmBlocked(conv, blocked) || (root?.deleted === true && !conv.e2ee)} encrypted={conv.e2ee}
        onSubmit={(text, picks, atts) => void sendMessage(convId, text, picks, rootSeq, atts)} />
      <div style={{ height: 10 }} />
    </aside>
  )
}
