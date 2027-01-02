import { useState } from 'react'
import { locale, msg, t } from '../i18n'
import { BadgeMode, NotificationLevel } from '../gen/orbits/v1/notify_pb'
import { AccountSection, DevicesSection, ProfileSection } from './Account'
import { platform } from '../platform'
import { externalAnswers } from '../lib/agentChats'
import { chooseExternalAnswers, disablePush, enablePush, hasScope, notice, setDesktopMuted, setUserBlock, updateNotificationSettings, useStore } from '../store/client'
import { BackButton, ThemeButton } from './common'
import { WorkspaceEditor } from './Workspaces'
import { ReportHistory } from './Reports'
import { FeedbackDialog } from './Feedback'
import { VersionSection } from './PwaUpdate'

const toTime = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
const fromTime = (t: string) => { const [h, m] = t.split(':').map(Number); return (h || 0) * 60 + (m || 0) }
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

function save(v: Parameters<typeof updateNotificationSettings>[0]) {
  updateNotificationSettings(v).catch(e => notice(errMsg(e)))
}

function DesktopNotifications() {
  const muted = useStore(s => s.desktopMuted)
  return <>
    <label className="check">
      <input type="checkbox" checked={!muted} onChange={e => setDesktopMuted(!e.target.checked)} />
      {t('Show desktop notifications on this device')}
    </label>
    <p className="muted">{t('Keep the app running to receive notifications. If none appear, allow Orbits notifications in your system settings.')}</p>
  </>
}

export function PushStatus() {
  const push = useStore(s => s.push)
  const registered = useStore(s => s.pushRegistered)
  const busy = useStore(s => s.pushBusy)
  if (push === 'unsupported') return <p className="muted">{t('This browser does not support push notifications. On iOS they work only in the app added to the Home Screen.')}</p>
  if (push === 'denied') return <p className="muted">{t('Notifications are blocked in this browser. Allow them in the site settings.')}</p>
  if (!registered) return <button className="send" disabled={busy} onClick={() => void enablePush(true)}>{busy ? t('Loading…') : t('Turn on notifications on this device')}</button>
  return (
    <div className="row-inline">
      <span>{t('✅ This device gets notifications')}</span>
      <button className="ghost" onClick={() => void disablePush().then(() => notice(t('Pushes are off on this device. Reload to turn them on again.')))}>{t('Turn off on this device')}</button>
    </div>
  )
}

const TABS = [['profile', msg('Profile')], ['account', msg('Account')], ['devices', msg('Devices')], ['notifications', msg('Notifications')], ['version', msg('Version')]] as const
type Tab = (typeof TABS)[number][0]

let lastTab: Tab = 'profile' // a language switch remounts the UI: come back to the same tab

export function SettingsPanel({ wsId }: { wsId?: string }) {
  const [tab, setTabState] = useState<Tab>(lastTab)
  const [editing, setEditing] = useState(false)
  const workspace = useStore(s => s.workspaces.find(w => String(w.id) === wsId))
  const canEdit = useStore(s => !!wsId && (hasScope(s, wsId, 'workspace:admin') || s.serverScopes.includes('server:admin')))
  const setTab = (t: Tab) => { lastTab = t; setTabState(t) }
  const feedbackOn = useStore(s => !!s.account?.feedbackEnabled) // the server relays it (ORBITS_FEEDBACK_URL)
  const [feedback, setFeedback] = useState(false)
  return (
    <>
      <div className="top">
        <BackButton />
        <b>{t('Settings')}</b>
        <div className="tabs" role="tablist">
          {TABS.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{t(l)}</button>)}
        </div>
        <div className="tools">
          {feedbackOn && <button className="ghost" onClick={() => setFeedback(true)}>💬 {t('Send feedback')}</button>}
          <ThemeButton />
        </div>
        {feedback && <FeedbackDialog onClose={() => setFeedback(false)} />}
      </div>
      <div className="settings">
        {tab === 'profile' && (wsId ? <>
          {workspace && canEdit && <section>
            <h3>{t('Workspace settings')}</h3>
            <button className="ghost" onClick={() => setEditing(true)}>{t('Edit workspace')}</button>
            {editing && <WorkspaceEditor key={wsId} workspace={workspace} onClose={() => setEditing(false)} />}
          </section>}
          <ProfileSection wsId={wsId} />
        </> : <p className="muted">{t('Choose a workspace')}</p>)}
        {tab === 'account' && <><AccountSection /><ExternalAnswersSection /><ReportHistory /><BlockedUsersSection /></>}
        {tab === 'devices' && <DevicesSection />}
        {tab === 'notifications' && <NotificationsSection />}
        {tab === 'version' && <VersionSection />}
      </div>
    </>
  )
}

/** Only where the workspace agent can use an external provider. */
function ExternalAnswersSection() {
  const chats = useStore(s => s.agentChats), state = externalAnswers(chats)
  const [busy, setBusy] = useState(false)
  if (!chats || state === 'none') return null
  return <section>
    <h3>{t('Workspace agent')}</h3>
    <label className="check"><input type="checkbox" checked={state === 'agreed'} disabled={busy} onChange={async e => {
      setBusy(true)
      try { await chooseExternalAnswers(e.target.checked) } catch (error) { notice(errMsg(error)) } finally { setBusy(false) }
    }} /> {t('Send questions to {provider}', { provider: chats.provider })}</label>
    <p className="muted">{t('When on, {provider} receives your questions, selected public channel messages and member profiles.', { provider: chats.provider })}</p>
  </section>
}

function BlockedUsersSection() {
  const blocked = useStore(s => s.blocked)
  const publicServer = useStore(s => s.account?.publicServer)
  const [busy, setBusy] = useState(false)
  if (!publicServer && !blocked.size) return null
  return <section>
    <h3>{t('Blocked users')}</h3>
    {!blocked.size && <p className="muted">{t('You have not blocked anyone')}</p>}
    {[...blocked.values()].map(user => <div className="row-inline" key={String(user.id)}>
      <span>{user.displayName || user.handle} <small className="muted">@{user.handle}</small></span>
      <button className="ghost" disabled={busy} onClick={async () => {
        setBusy(true)
        try { await setUserBlock(user.id, false) } catch (e) { notice(errMsg(e)) } finally { setBusy(false) }
      }}>{t('Unblock')}</button>
    </div>)}
  </section>
}

function NotificationsSection() {
  const n = useStore(s => s.notif)
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  const paused = n && Number(n.pausedUntil) > Date.now()

  return (
    <>
        <section>
          <h3>{t('This device')}</h3>
          {platform.notify ? <DesktopNotifications /> : <PushStatus />}
        </section>
        {!n ? <p className="muted">{t('Loading settings…')}</p> : (
          <>
            <section>
              <h3>{t('Pause')}</h3>
              {paused
                ? <div className="row-inline"><span>{t('Paused until {time}', { time: new Date(Number(n.pausedUntil)).toLocaleString(locale()) })}</span>
                    <button className="ghost" onClick={() => save({ pausedUntil: 0n })}>{t('Resume')}</button></div>
                : <div className="row-inline">
                    {[1, 8, 24].map(h => <button key={h} className="ghost" onClick={() => save({ pausedUntil: BigInt(Date.now() + h * 3_600_000) })}>{t('{n} h', { n: h })}</button>)}
                  </div>}
            </section>
            <section>
              <h3>{t('Do not disturb')}</h3>
              <label className="check">
                <input type="checkbox" checked={!!n.dnd?.enabled}
                  onChange={e => save({ dnd: { enabled: e.target.checked, startMinute: n.dnd?.enabled ? n.dnd.startMinute : 22 * 60, endMinute: n.dnd?.enabled ? n.dnd.endMinute : 7 * 60, timeZone: tz } })} />
                {t('Every day from')}
                <input type="time" aria-label={t('Start')} value={toTime(n.dnd?.enabled ? n.dnd.startMinute : 22 * 60)} disabled={!n.dnd?.enabled}
                  onChange={e => save({ dnd: { enabled: true, startMinute: fromTime(e.target.value), endMinute: n.dnd?.endMinute ?? 7 * 60, timeZone: tz } })} />
                {t('to')}
                <input type="time" aria-label={t('End')} value={toTime(n.dnd?.enabled ? n.dnd.endMinute : 7 * 60)} disabled={!n.dnd?.enabled}
                  onChange={e => save({ dnd: { enabled: true, startMinute: n.dnd?.startMinute ?? 22 * 60, endMinute: fromTime(e.target.value), timeZone: tz } })} />
                <small className="muted">({(n.dnd?.enabled && n.dnd.timeZone) || tz})</small>
              </label>
            </section>
            <section>
              <h3>{t('Display')}</h3>
              <label className="check"><input type="checkbox" checked={n.hidePreviews} onChange={e => save({ hidePreviews: e.target.checked })} /> {t('Hide message text in notifications')}</label>
              <label className="check"><input type="checkbox" checked={n.reactions} onChange={e => save({ reactions: e.target.checked })} /> {t('Notify me of reactions to my messages')}</label>
              <label className="check"><input type="checkbox" checked={n.emailDigest} onChange={e => save({ emailDigest: e.target.checked })} /> {t('Email digest of missed messages')}</label>
              <label className="check">
                {t('Badge count')}
                <select value={n.badge === BadgeMode.ALL_UNREAD ? 'all' : 'dm'} onChange={e => save({ badge: e.target.value === 'all' ? BadgeMode.ALL_UNREAD : BadgeMode.DMS_AND_MENTIONS })}>
                  <option value="dm">{t('DMs and mentions only')}</option>
                  <option value="all">{t('All unread messages')}</option>
                </select>
              </label>
            </section>
          </>
        )}
    </>
  )
}

/** Per-conversation override in the conversation header. */
export function ConversationLevel({ convId }: { convId: string }) {
  const n = useStore(s => s.notif)
  if (!n) return null
  const level = n.conversations[convId] ?? NotificationLevel.LEVEL_UNSPECIFIED
  return (
    <select className="level" aria-label={t('Notifications for this conversation')} title={t('Notifications for this conversation')} value={level}
      onChange={e => save({ conversations: { [convId]: Number(e.target.value) as NotificationLevel } })}>
      <option value={NotificationLevel.LEVEL_UNSPECIFIED}>{t('🔔 Default')}</option>
      <option value={NotificationLevel.ALL}>{t('🔔 All messages')}</option>
      <option value={NotificationLevel.MENTIONS}>{t('🔔 Mentions only')}</option>
      <option value={NotificationLevel.NOTHING}>{t('🔕 Off')}</option>
    </select>
  )
}
