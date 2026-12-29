import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { rest } from '../api/rest'
import { ReportHistorySchema, ReportReceiptSchema, SubmitReportSchema, type ReportReceipt } from '../gen/orbits/v1/reports_pb'
import { t } from '../i18n'
import { notice, refreshBlocks, useStore } from '../store/client'

export function ReportButton({ userId, message }: { userId: bigint; message?: { conversationId: bigint; seq: bigint } }) {
  const [open, setOpen] = useState(false)
  const title = message ? t('Report message') : t('Report user')
  return <><button type="button" className="ghost" title={title} aria-label={title} onClick={() => setOpen(true)}>{message ? '⚑' : title}</button>
    {open && createPortal(<ReportForm title={title} userId={userId} message={message} close={() => setOpen(false)} />, document.body)}</>
}

function ReportForm({ title, userId, message, close }: { title: string; userId: bigint; message?: { conversationId: bigint; seq: bigint }; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const canBlock = useStore(s => s.account?.publicServer && !s.blocked.has(userId))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { const el = dialog.current!; el.showModal(); return () => el.close() }, [])
  return <dialog className="dialog" ref={dialog} aria-label={title} onCancel={close}>
    <form className="inline-form feedback-form" onSubmit={async e => {
      e.preventDefault()
      if (busy) return
      const data = new FormData(e.currentTarget)
      const block = data.has('block')
      setBusy(true)
      try {
        const r = await rest('POST', '/v1/me/reports', ReportReceiptSchema, { schema: SubmitReportSchema, value: {
          userId, ...message, block, reason: String(data.get('reason')), details: String(data.get('details')), includeText: data.has('text'),
        } })
        if (block) void refreshBlocks().catch(() => {})
        notice(`${t('Report received')} #${r.id}`)
        close()
      } catch (e) { setError(String(e)); setBusy(false) }
    }}>
      <h2>{title}</h2>
      <label>{t('Reason for reporting')}<select name="reason" required defaultValue="">
        <option disabled value="">—</option><option value="spam">{t('Spam or advertising')}</option><option value="harassment">{t('Harassment')}</option>
        <option value="fraud">{t('Fraud or phishing')}</option><option value="content">{t('Inappropriate content')}</option>
        <option value="privacy">{t('Privacy violation')}</option><option value="other">{t('Other reason')}</option>
      </select></label>
      <label>{t('Details (optional)')}<textarea name="details" maxLength={1000} rows={3} /></label>
      <small>{t('The server administrator receives your account ID. Do not paste encrypted messages.')}</small>
      {message && <label className="check"><input type="checkbox" name="text" />{t('Include the current message text without attachments')}</label>}
      {canBlock && <label className="check"><input type="checkbox" name="block" />{t('Also block this user')}</label>}
      {error && <p role="alert">{error}</p>}
      <div className="row-inline"><button className="send" disabled={busy}>{t('Submit report')}</button><button type="button" className="ghost" onClick={close}>{t('Cancel')}</button></div>
    </form>
  </dialog>
}

export function ReportHistory() {
  const [rows, setRows] = useState<ReportReceipt[]>()
  const [error, setError] = useState('')
  const labels: Record<string, string> = { open: t('Report received'), reviewing: t('Under review'), resolved: t('Action taken'), dismissed: t('No action taken'), warning: t('Account warning: follow the server rules.') }
  return <div><button className="ghost" onClick={async () => {
    setError('')
    try { setRows((await rest('GET', '/v1/me/reports', ReportHistorySchema)).reports) } catch (e) { setError(String(e)) }
  }}>{t('Reports and warnings')}</button>
    {error && <p role="alert">{error}</p>}
    {rows?.length === 0 && <p>{t('No reports or warnings')}</p>}
    {rows?.map((r, i) => <p key={i}>{r.id !== 0n && `#${r.id} · `}{labels[r.status]} · {new Date(Number(r.createdAt)).toLocaleString()}</p>)}
  </div>
}
