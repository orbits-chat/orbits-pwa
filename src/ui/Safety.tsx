import { useEffect, useState } from 'react'
import { msg, t } from '../i18n'
import { confirmSafetyNumber, encryptionMembers, getState, nameOf, notice, safetyInfo, useStore, useView } from '../store/client'
import { Avatar, BackButton, ThemeButton } from './common'

type Info = Awaited<ReturnType<typeof safetyInfo>>[number]

const STATUS = { verified: msg('✅ Confirmed'), changed: msg('⚠️ Changed since you confirmed it'), unverified: msg('Not confirmed') } as const

/**
 * Safety numbers (docs/e2ee-devices.md): compare a person's number on both screens, in person or on a call. Equal
 * numbers mean the server showed both of you the same devices for them. Confirming approves their devices.
 */
export function SafetyPanel() {
  const s = useView()
  const convId = useStore(st => st.safetyConv)
  const pending = useStore(st => st.e2eePending)
  const conv = convId ? s.convs.get(convId) : undefined
  const wsId = conv ? String(conv.workspaceId) : s.wsId
  const me = s.me!
  const users = [...new Set([me.id, ...pending.map(p => p.userId), ...(conv ? encryptionMembers(conv) : [])])]
  const [info, setInfo] = useState<Info[]>([])
  const reload = () => safetyInfo(users).then(setInfo, e => notice(e instanceof Error ? e.message : String(e)))
  useEffect(() => { void reload() }, [users.join(), pending.length]) // eslint-disable-line react-hooks/exhaustive-deps

  const pendingOf = (u: bigint) => pending.filter(p => p.userId === u).length
  const row = (i: Info) => {
    const mine = i.userId === me.id
    const waiting = pendingOf(i.userId)
    return (
      <div key={String(i.userId)} className={`safety${waiting ? ' waiting' : ''}`}>
        <div className="safety-head">
          <Avatar id={i.userId} ws={wsId} name={nameOf(getState(), wsId, i.userId)} />
          <b>{mine ? t('My safety number') : nameOf(getState(), wsId, i.userId)}</b>
          <small>{t('{n} devices', { n: i.devices })}{!mine && ` · ${t(STATUS[i.status])}`}</small>
        </div>
        <code className="safety-number" aria-label={t('Safety number')}>{i.number}</code>
        {waiting > 0 && (
          <p className="safety-note">
            {mine
              ? t('{n} new devices signed in to your account. Approve only if the "My safety number" on that device matches the number above.', { n: waiting })
              : t('{n} new devices appeared. Check that it matches "My safety number" on their screen before you approve.', { n: waiting })}
          </p>
        )}
        {(!mine || waiting > 0) && (i.status !== 'verified' || waiting > 0) && (
          <button className="send" onClick={() => confirmSafetyNumber(i.userId).then(reload, e => notice(String(e)))}>
            {waiting > 0 ? t('The numbers match · Approve') : t('The numbers match')}
          </button>
        )}
      </div>
    )
  }

  return (
    <>
      <div className="top"><BackButton /><b>{t('Safety numbers')}</b><div className="tools"><ThemeButton /></div></div>
      <div className="browser">
        <p className="muted small">
          {t('Compare a person\'s number on both of your screens. If they match, the server shows both of you the same devices, so no device was slipped in. New devices join encrypted conversations only after their number is checked and approved.')}
        </p>
        <p className="muted small">{t('Approval lets a new device read messages sent after it joins. Earlier messages are not transferred to the new device.')}</p>
        {info.map(row)}
      </div>
    </>
  )
}
