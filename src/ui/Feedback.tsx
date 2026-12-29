import { useState, type FormEvent } from 'react'
import { notice, sendFeedback } from '../store/client'
import { Modal } from './AddPeople'
import { t } from '../i18n'

/** "Send feedback": shown only where the deployment takes it (feedbackEnabled). */
export function FeedbackDialog({ onClose }: { onClose(): void }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    if (!text.trim()) return
    setSending(true)
    try {
      await sendFeedback(text.trim())
      notice(t('Thanks! Your feedback was sent to the team.'))
      onClose()
    } catch (err) {
      notice(err instanceof Error ? err.message : String(err))
      setSending(false)
    }
  }
  return (
    <Modal title={t('Send feedback')} onClose={onClose}>
      <form className="inline-form feedback-form" onSubmit={onSubmit}>
        <small id="feedback-privacy">{t('Do not include personal information or passwords.')}</small>
        <textarea aria-describedby="feedback-privacy" autoFocus rows={6} maxLength={5000} value={text} onChange={e => setText(e.target.value)}
          placeholder={t('Bugs, ideas, anything that could be better')} aria-label={t('Feedback')} />
        <div className="row-inline picker-actions">
          <button className="send" disabled={sending || !text.trim()}>{t('Send')}</button>
          <button type="button" className="ghost" onClick={onClose}>{t('Cancel')}</button>
        </div>
      </form>
    </Modal>
  )
}
