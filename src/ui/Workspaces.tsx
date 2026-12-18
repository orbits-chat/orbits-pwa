import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { Workspace, WorkspaceDirectory } from '../gen/orbits/v1/auth_pb'
import { t } from '../i18n'
import { squareAvatar } from '../lib/media'
import { platform } from '../platform'
import { createWorkspace, discoverWorkspaces, joinListedWorkspace, selectWorkspace, updateWorkspace, useStore } from '../store/client'

const errMsg = (e: unknown) => e instanceof Error ? e.message : String(e)

export function WorkspaceAvatar({ name, avatarJpeg }: { name: string; avatarJpeg: Uint8Array }) {
  return <span className="workspace-avatar" aria-hidden="true">{avatarJpeg.length > 0
    ? <img alt="" src={`data:image/jpeg;base64,${btoa(String.fromCharCode(...avatarJpeg))}`} />
    : [...name].slice(0, 2).join('').toUpperCase() || '+'}</span>
}

function WorkspaceDialog({ title, onClose, children }: { title: string; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current?.showModal() }, [])
  return <dialog className="dialog wide workspace-dialog" ref={ref} aria-labelledby="workspace-dialog-title" onCancel={onClose}>
    <header className="dialog-head"><h2 id="workspace-dialog-title">{title}</h2>
      <button type="button" className="ghost" onClick={onClose} aria-label={t('Close')}>✕</button>
    </header>
    {children}
  </dialog>
}

export function WorkspaceEditor({ workspace, onClose }: { workspace?: Workspace; onClose(): void }) {
  const [description, setDescription] = useState(workspace?.description ?? '')
  const [listed, setListed] = useState(workspace?.listed ?? false)
  const [openJoin, setOpenJoin] = useState(workspace?.openJoin ?? false)
  const [avatar, setAvatar] = useState(workspace?.avatarJpeg ?? new Uint8Array())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const bytes = new TextEncoder().encode(description.trim()).length
  const server = new URL(platform.apiBase || location.origin, location.href).origin

  async function photo(file: File) {
    setBusy(true); setError(undefined)
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error(t('Choose an image under 10 MB.'))
      const blob = await squareAvatar(file, 96, 'image/jpeg')
      if (blob.type !== 'image/jpeg' || blob.size > 16 * 1024) throw new Error(t('Could not prepare the workspace photo.'))
      setAvatar(new Uint8Array(await blob.arrayBuffer()))
    } catch (e) { setError(errMsg(e)) } finally { setBusy(false) }
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const name = String(new FormData(e.currentTarget).get('name') ?? '').trim()
    if (!name || bytes > 500 || busy) return
    setBusy(true); setError(undefined)
    const value = { name, description: description.trim(), listed, openJoin, avatarJpeg: avatar === workspace?.avatarJpeg ? undefined : avatar }
    try {
      if (workspace) await updateWorkspace(workspace.id, value)
      else await createWorkspace(value)
      onClose()
    } catch (e) { setError(errMsg(e)) } finally { setBusy(false) }
  }

  return <WorkspaceDialog title={workspace ? t('Workspace settings') : t('Create workspace')} onClose={onClose}>
    <form className="workspace-form" onSubmit={save}>
      <label>{t('Workspace name')}<input name="name" defaultValue={workspace?.name} maxLength={80} required autoFocus /></label>
      <label>{t('Workspace description')} <textarea rows={3} value={description} onChange={e => setDescription(e.target.value)} aria-describedby="workspace-description-bytes" /></label>
      <small id="workspace-description-bytes" className={bytes > 500 ? 'err' : 'muted'}>{bytes} / 500 B</small>
      <div className="row-inline">
        <WorkspaceAvatar name={workspace?.name ?? ''} avatarJpeg={avatar} />
        <label>{t('Workspace photo')}
          <input type="file" accept="image/jpeg,image/png,image/webp" disabled={busy}
            onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void photo(file) }} />
        </label>
        {avatar.length > 0 && <button type="button" className="ghost" disabled={busy} onClick={() => setAvatar(new Uint8Array())}>{t('Remove photo')}</button>}
      </div>
      <label className="check"><input type="checkbox" checked={listed} aria-describedby="workspace-listing-help"
        onChange={e => { setListed(e.target.checked); if (!e.target.checked) setOpenJoin(false) }} />{t('List on this server')}</label>
      <p className="small" id="workspace-listing-help">{t('All signed-in users on {server} can find the name, description, and photo. Members, channels, and messages stay hidden from non-members.', { server })}</p>
      <label>{t('Who can join?')}
        <select value={openJoin ? 'open' : 'invite'} onChange={e => setOpenJoin(e.target.value === 'open')} aria-describedby="workspace-join-help">
          <option value="invite">{t('Invite only')}</option>
          <option value="open" disabled={!listed}>{t('Anyone signed in to this server')}</option>
        </select>
      </label>
      <p className="small" id="workspace-join-help">{t('List the workspace to allow joining without an invite. Changing this setting does not remove existing members.')}</p>
      {error && <div className="err" role="alert">{error}</div>}
      <div className="dialog-actions"><button type="button" className="ghost" onClick={onClose}>{t('Cancel')}</button>
        <button className="send" disabled={busy || bytes > 500}>{workspace ? t('Save') : t('Create')}</button></div>
    </form>
  </WorkspaceDialog>
}

export function WorkspaceDirectoryDialog({ onClose }: { onClose(): void }) {
  const [query, setQuery] = useState('')
  const [page, setPage] = useState<{ after: bigint }>()
  const [rows, setRows] = useState<WorkspaceDirectory['workspaces']>([])
  const [next, setNext] = useState(0n)
  const [loading, setLoading] = useState(true)
  const [joining, setJoining] = useState(false)
  const [error, setError] = useState<string>()
  const mine = useStore(s => s.workspaces)

  useEffect(() => {
    let live = true
    const timer = window.setTimeout(() => {
      discoverWorkspaces(query, page?.after).then(result => {
        if (!live) return
        setRows(old => page ? [...old, ...result.workspaces] : result.workspaces)
        setNext(result.nextAfterId)
      }).catch(e => { if (live) setError(errMsg(e)) }).finally(() => { if (live) setLoading(false) })
    }, page ? 0 : 180)
    return () => { live = false; clearTimeout(timer) }
  }, [query, page])

  async function join(id: bigint) {
    setJoining(true); setError(undefined)
    try { await joinListedWorkspace(id); onClose() }
    catch (e) { setError(errMsg(e)) } finally { setJoining(false) }
  }

  return <WorkspaceDialog title={t('Browse workspaces')} onClose={onClose}>
    <label>{t('Search by workspace name or description')}
      <input type="search" autoFocus maxLength={100} value={query}
        onChange={e => { setQuery(e.target.value); setPage(undefined); setRows([]); setNext(0n); setError(undefined); setLoading(true) }} />
    </label>
    {error && <div className="err" role="alert">{error}</div>}
    {loading && <p role="status">{t('Loading…')}</p>}
    {!loading && !error && !rows.length && <p>{t('No listed workspaces found.')}</p>}
    <ul className="workspace-directory" aria-busy={loading}>
      {rows.map(w => {
        const member = mine.some(m => m.id === w.id)
        return <li key={String(w.id)}><WorkspaceAvatar name={w.name} avatarJpeg={w.avatarJpeg} />
          <div><b>{w.name}</b>{w.description && <p>{w.description}</p>}</div>
          {member ? <button className="ghost" onClick={() => { selectWorkspace(String(w.id)); onClose() }}>{t('Open')}</button>
            : w.openJoin ? <button className="send" disabled={joining} onClick={() => void join(w.id)}>{t('Join')}</button>
              : <small className="muted">{t('Invite only')}</small>}
        </li>
      })}
    </ul>
    {!!next && <button className="ghost" disabled={loading} onClick={() => { setLoading(true); setError(undefined); setPage({ after: next }) }}>{t('Load more')}</button>}
  </WorkspaceDialog>
}
