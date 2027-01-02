import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react'
import { uploadBlob } from '../api/upload'
import type { Member } from '../gen/orbits/v1/auth_pb'
import { Conversation_Kind } from '../gen/orbits/v1/timeline_pb'
import { sealFile } from '../e2ee/files'
import { msg, t } from '../i18n'
import { formatSize, prepareImage, sha256 } from '../lib/media'
import { applyInlineFormat, findPicks, mentionQuery, type InlineFormat, type Pick } from '../lib/text'
import { chooseExternalAnswers, getState, nameOf, notice, searchMembers, stopTyping, threadKey, typing, useStore } from '../store/client'
import { externalAnswers, workspaceAnswersSince } from '../lib/agentChats'
import type { OutboxAttachment } from '../store/db'
import { Avatar } from './common'
import { Icon } from './Icon'

const MAX_TEXT_BYTES = 16 * 1024
const MAX_ATTACHMENTS = 10
const FORMATS: { f: InlineFormat; label: string; mark: string }[] = [
  { f: 'bold', label: msg('Bold'), mark: 'B' }, { f: 'italic', label: msg('Italic'), mark: 'I' }, { f: 'code', label: msg('Code'), mark: '</>' },
]

interface Upload {
  key: string
  file: File
  preview?: string
  progress: number
  status: 'uploading' | 'done' | 'error'
  error?: string
  att?: OutboxAttachment
  abort: AbortController
}

/**
 * Uploads a file (and its thumbnail) before the message is sent; the message then only carries upload ids (CG 9).
 * In E2EE conversations both are encrypted first, and the server learns neither name nor type (CG 13).
 */
async function runUpload(u: Upload, update: (patch: Partial<Upload>) => void, encrypted: boolean) {
  try {
    const { file } = u
    const meta = file.type.startsWith('image/') ? await prepareImage(file) : null
    let thumbId: bigint | undefined
    let id: bigint
    let key: OutboxAttachment['key']
    let hash: Uint8Array
    if (encrypted) {
      const thumb = meta?.thumbnail ? await sealFile(await meta.thumbnail.arrayBuffer()) : undefined
      if (thumb) thumbId = await uploadBlob(new Blob([thumb.data], { type: 'application/octet-stream' }), 'encrypted', undefined, u.abort.signal)
      const sealed = await sealFile(await file.arrayBuffer())
      const blob = new Blob([sealed.data], { type: 'application/octet-stream' })
      id = await uploadBlob(blob, 'encrypted', progress => update({ progress }), u.abort.signal)
      key = { key: sealed.key, nonce: sealed.nonce, thumbnailKey: thumb?.key, thumbnailNonce: thumb?.nonce }
      hash = await sha256(blob) // of the bytes as uploaded
    } else {
      if (meta?.thumbnail) thumbId = await uploadBlob(meta.thumbnail, `thumb-${file.name.replace(/\.[^.]*$/, '')}.webp`, undefined, u.abort.signal)
      id = await uploadBlob(file, file.name, progress => update({ progress }), u.abort.signal)
      hash = await sha256(file)
    }
    const att: OutboxAttachment = {
      uploadId: String(id), name: file.name, mime: file.type || 'application/octet-stream', size: file.size,
      width: meta?.width, height: meta?.height, blurhash: meta?.blurhash || undefined,
      sha256: hash, thumbnailUploadId: thumbId ? String(thumbId) : undefined, key,
    }
    update({ status: 'done', progress: 1, att })
  } catch (e) {
    if (!u.abort.signal.aborted) update({ status: 'error', error: e instanceof Error ? e.message : String(e) })
  }
}

interface Suggestion { label: string; hint: string; target: Pick['target']; id: bigint }

function draftHighlights(text: string, picks: Pick[]) {
  const parts = []
  let pos = 0
  for (const { at, p } of findPicks(text, picks)) {
    if (at < pos) continue
    parts.push(text.slice(pos, at), <mark key={at}>{p.label}</mark>)
    pos = at + p.label.length
  }
  return pos ? [...parts, text.slice(pos), '\u200b'] : null
}

export function Composer(props: {
  convId: string
  wsId: string
  placeholder: string
  disabled?: boolean
  threadRoot?: bigint
  initial?: { text: string; picks: Pick[] }
  submitLabel?: string
  allowFiles?: boolean // default true
  encrypted?: boolean // E2EE conversation: files are encrypted before upload
  onSubmit(text: string, picks: Pick[], attachments: OutboxAttachment[]): void
  onCancel?(): void
}) {
  const { convId, wsId, onSubmit, onCancel } = props
  const drafts = useStore(s => s.drafts)
  const answers = useStore(s => workspaceAnswersSince(s.convs.get(convId), s.agentChats))
  const draftKey = threadKey(convId, props.threadRoot ?? 0n)
  const initial = props.initial ?? drafts.get(draftKey)
  const [text, setValue] = useState(initial?.text ?? '')
  const picks = useRef<Pick[]>(initial?.picks ?? [])
  function setText(next: string) {
    setValue(next)
    if (props.initial) return
    if (!next) picks.current = []
    if (next && getState().convs.has(convId)) drafts.set(draftKey, { text: next, picks: picks.current })
    else drafts.delete(draftKey)
  }
  const area = useRef<HTMLTextAreaElement>(null)
  const mirror = useRef<HTMLDivElement>(null)
  const highlights = draftHighlights(text, picks.current)
  function syncHighlights() {
    if (!mirror.current || !area.current) return
    mirror.current.style.width = `${area.current.clientWidth}px`
    mirror.current.scrollTop = area.current.scrollTop
  }
  useLayoutEffect(() => {
    if (!mirror.current || !area.current) return
    syncHighlights()
    const observer = new ResizeObserver(syncHighlights)
    observer.observe(area.current)
    return () => observer.disconnect()
  }, [!!highlights])
  useLayoutEffect(syncHighlights, [text])
  const [mq, setMq] = useState<ReturnType<typeof mentionQuery>>(null)
  const conversations = useStore(s => s.convs)
  const [members, setMembers] = useState<Member[]>([])
  const [active, setActive] = useState(0)
  const [sel, setSel] = useState<[number, number]>([0, 0]) // the textarea's selection, for the format buttons
  const editing = !!props.initial
  const tooLong = new TextEncoder().encode(text).length > MAX_TEXT_BYTES
  const [uploads, setUploads] = useState<Upload[]>([])
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const uploadsRef = useRef(uploads)
  uploadsRef.current = uploads
  const busy = uploads.some(u => u.status !== 'done')
  const canSend = (!!text.trim() || (uploads.length > 0 && !editing)) && !tooLong && !busy && !props.disabled

  // previews are object URLs; free them, and stop uploads, when the composer goes away
  useEffect(() => () => uploadsRef.current.forEach(u => { u.abort.abort(); if (u.preview) URL.revokeObjectURL(u.preview) }), [])

  function addFiles(files: FileList | File[]) {
    if (editing || props.disabled || props.allowFiles === false) return
    const room = MAX_ATTACHMENTS - uploadsRef.current.length
    const list = [...files].slice(0, Math.max(0, room))
    const added = list.map(file => ({
      key: crypto.randomUUID(), file, progress: 0, status: 'uploading' as const, abort: new AbortController(),
      preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
    }))
    setUploads(cur => [...cur, ...added])
    for (const u of added) {
      void runUpload(u, patch => setUploads(cur => cur.map(x => (x.key === u.key ? { ...x, ...patch } : x))), !!props.encrypted)
    }
  }

  function removeUpload(key: string) {
    const u = uploads.find(x => x.key === key)
    u?.abort.abort()
    if (u?.preview) URL.revokeObjectURL(u.preview)
    setUploads(cur => cur.filter(x => x.key !== key))
  }

  function onPaste(e: ClipboardEvent) {
    if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files) }
  }
  function onDrop(e: DragEvent) {
    if (!e.dataTransfer.files.length) return
    e.preventDefault()
    setDragging(false)
    addFiles(e.dataTransfer.files)
  }

  useEffect(() => { if (editing) area.current?.focus() }, [editing])

  // member search for the autocomplete, debounced
  useEffect(() => {
    if (mq?.prefix !== '@') return
    let live = true
    const t = window.setTimeout(() => {
      searchMembers(wsId, mq.query).then(m => { if (live) setMembers(m) }).catch(() => {})
    }, 150)
    return () => { live = false; clearTimeout(t) }
  }, [mq?.prefix, mq?.query, wsId]) // eslint-disable-line react-hooks/exhaustive-deps

  const suggestions: Suggestion[] = mq?.prefix === '#' ? [...conversations.values()]
    .filter(c => String(c.workspaceId) === wsId && c.kind === Conversation_Kind.CHANNEL && !c.archived && c.name.toLowerCase().includes(mq.query.toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name)).slice(0, 10)
    .map(c => ({ id: c.id, label: `#${c.name}`, hint: '', target: { case: 'channelId', value: c.id } })) : mq ? [
    ...members.filter(m => m.user).map(m => ({
      label: `@${nameOf(getState(), wsId, m.user!.id)}`, hint: `@${m.user!.handle}`,
      target: { case: 'userId' as const, value: m.user!.id }, id: m.user!.id,
    })),
    ...(['channel', 'here'] as const).filter(k => k.startsWith(mq.query.toLowerCase())).map((k, i) => ({
      label: `@${k}`, hint: k === 'channel' ? t('Notify every member') : t('Members who are online'), target: { case: k, value: true as const }, id: BigInt(-1 - i),
    })),
  ] : []

  function pick(s: Suggestion) {
    if (!mq) return
    const caret = area.current?.selectionStart ?? text.length
    const next = text.slice(0, mq.start) + s.label + ' ' + text.slice(caret)
    picks.current = [...picks.current, { label: s.label, target: s.target }]
    setText(next)
    setMq(null)
    const pos = mq.start + s.label.length + 1
    requestAnimationFrame(() => { area.current?.focus(); area.current?.setSelectionRange(pos, pos) })
  }

  /** ORB-2: wraps the selection in markers the renderer reads, keeping it selected; picks still match their labels. */
  function applyFormat(f: InlineFormat) {
    const r = applyInlineFormat(text, sel[0], sel[1], f, picks.current)
    if (!r) return
    reselect.current = [r.start, r.end]
    setText(r.text)
    setSel([r.start, r.end])
  }
  // after the new text is in the textarea (which moved the caret to the end), select the formatted text again
  const reselect = useRef<[number, number]>(undefined)
  useLayoutEffect(() => {
    const r = reselect.current
    if (!r) return
    reselect.current = undefined
    area.current?.focus()
    area.current?.setSelectionRange(r[0], r[1])
  }, [text])

  function submit() {
    const t = text.trim()
    if (!canSend) return
    if (editing && t === props.initial!.text) return onCancel?.()
    onSubmit(t, picks.current, uploads.flatMap(u => (u.att ? [u.att] : [])))
    if (!editing) {
      setText('')
      setSel([0, 0])
      uploads.forEach(u => u.preview && URL.revokeObjectURL(u.preview))
      setUploads([])
    }
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return
    if (mq && suggestions.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); return setActive((active + 1) % suggestions.length) }
      if (e.key === 'ArrowUp') { e.preventDefault(); return setActive((active - 1 + suggestions.length) % suggestions.length) }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); return pick(suggestions[Math.min(active, suggestions.length - 1)]) }
      if (e.key === 'Escape') { e.preventDefault(); return setMq(null) }
    }
    if (e.key === 'Escape' && onCancel) { e.preventDefault(); return onCancel() }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit() }
  }

  return (
    <form className={`composer${editing ? ' editing' : ''}${dragging ? ' dragging' : ''}`} onSubmit={e => { e.preventDefault(); submit() }}
      onDragOver={e => { if (!editing && e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true) } }}
      onDragLeave={() => setDragging(false)} onDrop={onDrop}>
      {!editing && answers !== undefined && <AnswerScope />}
      {uploads.length > 0 && (
        <div className="uploads">
          {uploads.map(u => (
            <div key={u.key} className={`up ${u.status}`} title={u.error ?? u.file.name}>
              {u.preview ? <img src={u.preview} alt="" /> : <span className="fi">{(u.file.name.split('.').pop() ?? '').slice(0, 4).toUpperCase() || 'FILE'}</span>}
              <span className="up-meta"><b>{u.file.name}</b><small>{u.status === 'error' ? u.error : u.status === 'done' ? formatSize(u.file.size) : `${Math.round(u.progress * 100)}%`}</small></span>
              {u.status === 'uploading' && <i className="bar" style={{ width: `${Math.round(u.progress * 100)}%` }} />}
              <button type="button" onClick={() => removeUpload(u.key)} aria-label={t('Remove {name}', { name: u.file.name })}>✕</button>
            </div>
          ))}
        </div>
      )}
      {mq && suggestions.length > 0 && (
        <div className="suggest" role="listbox" aria-label={t('Mentions')}>
          {suggestions.map((s, i) => (
            <button type="button" role="option" aria-selected={i === active} key={String(s.id)} className={i === active ? 'on' : ''}
              onMouseDown={e => { e.preventDefault(); pick(s) }}>
              {s.target.case === 'userId' ? <Avatar id={s.id} name={s.label.slice(1)} ws={wsId} /> : <span className="av at">{mq.prefix}</span>}
              <b>{s.label}</b><small>{s.hint}</small>
            </button>
          ))}
        </div>
      )}
      <div className="draft-field">
      {highlights && <div className="draft-highlights" aria-hidden="true" ref={mirror}>{highlights}</div>}
      <textarea
        ref={area}
        onScroll={syncHighlights}
        value={text}
        rows={Math.min(8, text.split('\n').length)}
        placeholder={props.disabled ? t('This conversation is archived') : props.placeholder}
        disabled={props.disabled}
        aria-label={editing ? t('Edit message') : t('Message')}
        onKeyDown={onKey}
        onChange={e => {
          const v = e.target.value
          setText(v)
          const q = mentionQuery(v, e.target.selectionStart)
          setMq(q)
          if (q?.query !== mq?.query || q?.prefix !== mq?.prefix) setActive(0)
          if (editing) return
          if (v) typing(convId)
          else stopTyping(convId)
        }}
        onSelect={e => setSel([e.currentTarget.selectionStart, e.currentTarget.selectionEnd])}
        onBlur={() => setTimeout(() => setMq(null), 100)}
        onPaste={onPaste}
      />
      </div>
      {sel[0] !== sel[1] && !props.disabled && (
        <div className="format-bar" role="toolbar" aria-label={t('Formatting')}>
          {FORMATS.map(({ f, label, mark }) => (
            // mousedown would move focus off the textarea and drop the selection on touch screens
            <button key={f} type="button" className={`ghost fmt-${f}`} aria-label={t(label)} title={t(label)}
              disabled={!applyInlineFormat(text, sel[0], sel[1], f, picks.current)}
              onMouseDown={e => e.preventDefault()} onClick={() => applyFormat(f)}>{mark}</button>
          ))}
        </div>
      )}
      <div className="row">
        {!editing && props.allowFiles !== false && (
          <>
            <input ref={fileInput} type="file" multiple hidden aria-label={t('Attach files')}
              onChange={e => { if (e.target.files) addFiles(e.target.files); e.target.value = '' }} />
            <button type="button" className="clip" onClick={() => fileInput.current?.click()} disabled={props.disabled} title={t('Attach files')} aria-label={t('Attach files')}><Icon name="attach" /></button>
          </>
        )}
        {tooLong ? <span className="err">{t('The message is too long (16 KiB at most)')}</span>
          : <span className="hint">{editing ? t('Enter to save · Esc to cancel') : t('Enter to send · Shift+Enter for a new line · @ to mention')}</span>}
        {editing && <button type="button" className="ghost" onClick={onCancel}>{t('Cancel')}</button>}
        <button className="send" disabled={!canSend}>{props.submitLabel ?? t('Send ↵')}</button>
      </div>
    </form>
  )
}

/** Where answers come from. Asks once per account before questions go to an external provider; Settings changes it later. */
function AnswerScope() {
  const chats = useStore(s => s.agentChats), state = externalAnswers(chats), provider = chats?.provider ?? ''
  const [busy, setBusy] = useState(false)
  const choose = (agree: boolean) => {
    setBusy(true)
    chooseExternalAnswers(agree).catch(e => notice(e instanceof Error ? e.message : String(e))).finally(() => setBusy(false))
  }
  return <div className="assistant-scope">
    {state === 'ask' ? t('Send your questions to {provider}? To write answers, it receives your current and earlier questions, selected public channel messages, and the names, handles and titles of members. Otherwise answers come only from a search on this server. You can change this in Settings.', { provider })
      : state === 'agreed' ? t('{provider} receives your questions, selected public channel messages and member profiles.', { provider })
      : t('Search your public channels and member profiles on this server.')}
    {state === 'ask' && <span className="assistant-choice">
      <button type="button" className="link" disabled={busy} onClick={() => choose(true)}>{t('Agree and use')}</button>
      <button type="button" className="link" disabled={busy} onClick={() => choose(false)}>{t('Search this server only')}</button>
    </span>}
  </div>
}
