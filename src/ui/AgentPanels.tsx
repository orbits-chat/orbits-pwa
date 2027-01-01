import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { rest } from '../api/rest'
import { PersonalAgentSchema, WorkspaceBriefSchema, type PersonalAgent, type WorkspaceBrief } from '../gen/orbits/v1/agent_pb'
import { t } from '../i18n'
import { getState, loadAgentChats, messageLink, notice, openDm, openMessageLink, useStore } from '../store/client'
import { Icon } from './Icon'
import { WorkspaceDialog } from './Workspaces'

const errorText = (e: unknown) => e instanceof Error ? e.message : String(e)

type Panel = { wsId: string; onClose(): void }

export function AgentPanels({ wsId, personal, brief }: { wsId: string; personal: boolean; brief: boolean }) {
  const [open, setOpen] = useState<'personal' | 'brief'>()
  const onClose = () => setOpen(undefined)
  return <>
    {brief && <button className="ch" onClick={() => setOpen('brief')}>
      <Icon name="quote" /><span className="nm">{t('Workspace highlights')}</span>
    </button>}
    {personal && <button className="ch" onClick={() => setOpen('personal')}>
      <Icon name="settings" /><span className="nm">{t('My agent')}</span>
    </button>}
    {brief && open === 'brief' && createPortal(<Brief wsId={wsId} onClose={onClose} />, document.body)}
    {personal && open === 'personal' && createPortal(<Personal wsId={wsId} onClose={onClose} />, document.body)}
  </>
}

function Brief({ wsId, onClose }: Panel) {
  const [brief, setBrief] = useState<WorkspaceBrief>()
  const [error, setError] = useState('')
  const convs = useStore(s => s.convs)
  useEffect(() => {
    let live = true
    const refresh = () => {
      if (document.hidden) return
      rest('GET', `/v1/workspaces/${wsId}/workspace-agent`, WorkspaceBriefSchema).then(result => {
        if (live) { setBrief(result); setError('') }
      }).catch(e => { if (live) { setBrief(undefined); setError(errorText(e)) } })
    }
    refresh()
    const timer = window.setInterval(refresh, 20000)
    return () => { live = false; window.clearInterval(timer) }
  }, [wsId])
  const recaps = brief?.recaps.filter(r => {
    const c = convs.get(String(r.conversationId))
    return c && String(c.workspaceId) === wsId && !c.archived && !c.e2ee
  })
  return <WorkspaceDialog title={t('Workspace highlights')} onClose={onClose}>
    <p className="small">{t('Highlights from your channels and group chats over the last 24 hours. Selected on this server, without DMs or encrypted messages.')}</p>
    {brief?.externalSummaries && <p className="small">{t('Selected public channel excerpts are sent to an external AI provider. Check summaries against the original messages.')}</p>}
    {error ? <div className="err" role="alert">{error}</div> : !recaps ? <p>{t('Loading…')}</p>
      : !recaps.length ? <p>{t('No highlights yet. New discussions appear here automatically.')}</p>
      : recaps.map(r => <section key={String(r.conversationId)} className="agent-recap">
        <b>{r.name || t('Conversation')}</b>
        {r.summary && <p className="agent-summary"><strong>{t('AI summary')}</strong> <bdi>{r.summary}</bdi></p>}
        {r.highlights.map(h => {
          const href = messageLink(String(r.conversationId), h.seq, h.threadRootSeq)
          return <a key={String(h.seq)} href={href} onClick={e => {
            if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && openMessageLink(href)) { e.preventDefault(); onClose() }
          }}><Icon name="link" />{h.text}</a>
        })}
      </section>)}
  </WorkspaceDialog>
}

function localTime(at: bigint) {
  const date = new Date(Number(at))
  return new Date(+date - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

function Personal({ wsId, onClose }: Panel) {
  const path = `/v1/workspaces/${wsId}/personal-agent`
  const [agent, setAgent] = useState<PersonalAgent>()
  const [scheduled, setScheduled] = useState(false)
  const [paused, setPaused] = useState(false)
  const confirmation = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    rest('GET', path, PersonalAgentSchema).then(a => {
      if (live) { setAgent(a); setScheduled(!!a.schedule); setPaused(a.paused) }
    }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [path])
  async function submit(form: FormData | 'delete') {
    if (!agent || busy) return
    const owner = getState().me?.id
    const current = () => getState().wsId === wsId && getState().me?.id === owner
    setBusy(true); setError('')
    try {
      if (form === 'delete') {
        confirmation.current?.close()
        await rest('DELETE', path, null)
      } else {
        const read = (key: string) => String(form.get(key) ?? '').trim()
        const previous = agent.schedule?.startAt
        const repeat = Number(read('repeat'))
        if (scheduled && repeat > 0 && repeat < 15) return setError(t('Repeat every 15 to 10080 minutes, or enter 0 to run once.'))
        const saved = await rest('PUT', path, PersonalAgentSchema, { schema: PersonalAgentSchema, value: {
          revision: agent.revision, user: agent.user, displayName: read('name'), systemPrompt: read('prompt'), paused,
          backgroundTask: read('task'), schedule: scheduled ? { prompt: read('scheduled'), repeatMinutes: repeat,
            startAt: previous && localTime(previous) === read('time') ? previous : BigInt(new Date(read('time')).getTime()) } : undefined,
        } })
        if (!current()) return
        if (!saved.paused && saved.user && (!agent.user || read('task'))) void openDm(wsId, saved.user.id).catch(e => notice(errorText(e)))
      }
      if (current()) { void loadAgentChats(wsId); onClose() }
    } catch (err) { setError(errorText(err)) } finally { setBusy(false) }
  }
  return <WorkspaceDialog title={t('My agent')} onClose={() => { if (!busy) onClose() }}>
    {!agent && !error && <p>{t('Loading…')}</p>}
    {agent && <form className="workspace-form channel-form" onSubmit={e => { e.preventDefault(); void submit(new FormData(e.currentTarget)) }}>
      <p className="small">{t('Only you can chat with this agent. Your messages and tasks go to {model} through the workspace runner. No end-to-end encryption, channels or tools.', { model: agent.model })}</p>
      <label>{t('Display name')}<input name="name" required maxLength={80} defaultValue={agent.displayName || t('My agent')} /></label>
      <label>{t('Instructions')}<textarea name="prompt" rows={3} maxLength={16384} defaultValue={agent.systemPrompt} /></label>
      <label className="check"><input type="checkbox" checked={scheduled} onChange={e => setScheduled(e.target.checked)} />{t('Schedule a task')}</label>
      {scheduled && <>
        <label>{t('Scheduled task')}<textarea name="scheduled" required rows={2} maxLength={2048} defaultValue={agent.schedule?.prompt} /></label>
        <label>{t('Start in local time')}<input name="time" type="datetime-local" required defaultValue={agent.schedule && localTime(agent.schedule.startAt)} /></label>
        <label>{t('Repeat every 15 to 10080 minutes, or enter 0 to run once.')}<input name="repeat" type="number" min={0} max={10080} required defaultValue={agent.schedule?.repeatMinutes ?? 0} /></label>
      </>}
      <label>{t('Run in the background on save (optional)')}<textarea name="task" disabled={paused} rows={2} maxLength={2048} /></label>
      <p className="small">{t('Results arrive by DM. Tasks need a free runner slot within two minutes. Saving changes stops work in progress.')}</p>
      <label className="check"><input type="checkbox" checked={paused} onChange={e => setPaused(e.target.checked)} />{t('Pause')}</label>
      <div className="dialog-actions row-inline">
        {agent.user && <button type="button" className="blk danger-btn" aria-haspopup="dialog" disabled={busy} onClick={() => confirmation.current?.showModal()}>{t('Delete')}</button>}
        <button type="button" className="ghost" disabled={busy} onClick={onClose}>{t('Cancel')}</button>
        <button className="send" disabled={busy}>{t('Save')}</button>
      </div>
    </form>}
    {agent?.user && <dialog ref={confirmation} className="dialog workspace-dialog" aria-labelledby="delete-agent-confirmation" onCancel={e => e.stopPropagation()}>
      <p id="delete-agent-confirmation">{t('Delete this agent and its tasks. Keep past messages.')}</p>
      <div className="dialog-actions">
        <button type="button" className="ghost" onClick={() => confirmation.current?.close()}>{t('Cancel')}</button>
        <button type="button" className="send danger-fill" disabled={busy} onClick={() => void submit('delete')}>{t('Delete')}</button>
      </div>
    </dialog>}
    {error && <div className="err" role="alert">{error}</div>}
  </WorkspaceDialog>
}
