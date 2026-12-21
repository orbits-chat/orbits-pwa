import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { SearchHit } from '../gen/orbits/v1/search_pb'
import type { Event } from '../gen/orbits/v1/timeline_pb'
import { t } from '../i18n'
import { getState, jumpTo, nameOf, notice, openThread, searchLocal, searchMessages, useStore, useView } from '../store/client'
import { Avatar, BackButton, formatDay, formatTime, ThemeButton } from './common'
import { convName } from './Shell'

interface Row { key: string; convId: string; wsId: string; event: Event; text: string; edited: boolean; local: boolean }

/** Marks every query word in the text (case-insensitive); text only, never HTML. */
function highlight(text: string, words: string[]): ReactNode[] {
  if (!words.length) return [text]
  const re = new RegExp(`(${words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi')
  return text.split(re).map((part, i) => (i % 2 === 1 ? <mark key={i}>{part}</mark> : part))
}

function threadRootOf(e: Event): bigint {
  return e.body.case === 'plain' && e.body.value.kind.case === 'message' ? e.body.value.kind.value.threadRootSeq : 0n
}

/** Opens a hit: a thread reply opens its thread next to the root. */
async function open(r: Row) {
  const root = threadRootOf(r.event)
  await jumpTo(r.convId, root || r.event.seq)
  if (root) await openThread(r.convId, root)
}

export function SearchPanel({ wsId }: { wsId?: string }) {
  useStore(s => s.timelines)
  useStore(s => s.convs)
  const blocked = useStore(s => s.blocked)
  const s = useView()
  const [q, setQ] = useState('')
  const [all, setAll] = useState(false) // every workspace, not just this one
  const [hits, setHits] = useState<SearchHit[]>([])
  const [cursor, setCursor] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const scope = all ? undefined : wsId
  const words = useMemo(() => q.trim().split(/\s+/).filter(Boolean), [q])

  useEffect(() => {
    setHits([]); setCursor(''); setDone(false)
    if (!q.trim()) return
    let live = true
    const t = window.setTimeout(() => {
      setBusy(true)
      searchMessages(q.trim(), scope)
        .then(r => { if (live) { setHits(r.hits); setCursor(r.nextCursor); setDone(true) } })
        .catch(e => live && notice(e instanceof Error ? e.message : String(e)))
        .finally(() => live && setBusy(false))
    }, 250)
    return () => { live = false; clearTimeout(t) }
  }, [q, scope])

  async function more() {
    setBusy(true)
    try {
      const r = await searchMessages(q.trim(), scope, cursor)
      setHits(h => [...h, ...r.hits]); setCursor(r.nextCursor)
    } catch (e) { notice(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
  }

  const local = useMemo(() => (q.trim() ? searchLocal(q.trim(), scope) : []), [q, scope, s.timelines]) // eslint-disable-line react-hooks/exhaustive-deps
  const rows: Row[] = [
    ...local.map(l => ({ key: `l${l.convId}:${l.event.seq}`, convId: l.convId, wsId: String(s.convs.get(l.convId)?.workspaceId ?? ''), event: l.event, text: l.text, edited: false, local: true })),
    ...hits.filter(h => h.event).map(h => ({
      key: `${h.event!.conversationId}:${h.event!.seq}`, convId: String(h.event!.conversationId), wsId: String(h.workspaceId),
      event: h.event!, text: h.content?.text ?? '', edited: h.edited, local: false,
    })),
  ].filter(r => !blocked.has(r.event.senderId))

  return (
    <>
      <div className="top"><BackButton /><b>{t('Search')}</b><div className="tools"><ThemeButton /></div></div>
      <div className="browser">
        <input className="search-input" autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={t('Search messages')} aria-label={t('Search messages')} />
        <label className="e2ee-opt"><input type="checkbox" checked={all} onChange={e => setAll(e.target.checked)} /> {t('All workspaces')}</label>
        {rows.map(r => {
          const conv = s.convs.get(r.convId)
          const root = threadRootOf(r.event)
          return (
            <button key={r.key} className="hit" onClick={() => void open(r)}>
              <Avatar id={r.event.senderId} name={nameOf(getState(), r.wsId, r.event.senderId)} ws={r.wsId} />
              <span className="hit-main">
                <span className="hit-meta">
                  <b>{nameOf(getState(), r.wsId, r.event.senderId)}</b>
                  <span>{conv ? `${conv.e2ee ? '🔒 ' : '#'}${convName(s, conv)}` : t('Conversation')}{root ? ` · ${t('thread')}` : ''}</span>
                  <time>{formatDay(r.event.createdAt)} {formatTime(r.event.createdAt)}</time>
                </span>
                <span className="hit-text">{highlight(r.text, words)}{r.edited && <span className="edited">{t('(edited)')}</span>}</span>
              </span>
            </button>
          )
        })}
        {q.trim() && done && rows.length === 0 && !busy && <div className="empty-hint">{t('No results')}</div>}
        {busy && <div className="feed-top">{t('Searching…')}</div>}
        {cursor && !busy && <button className="ghost" onClick={() => void more()}>{t('More')}</button>}
        {q.trim() && <p className="muted small">{t('Encrypted conversations are searched only as far as this device has opened them.')}</p>}
      </div>
    </>
  )
}
