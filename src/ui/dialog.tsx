import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { t } from '../i18n'

// In-app replacements for confirm() and prompt(): themed, accessible, and the same in a desktop shell.

interface Ask {
  title: string
  body?: string
  confirm: string
  danger?: boolean
  input?: { value: string; label: string; maxLength?: number }
  choices?: { value: string; label: string }[] // radio options; the result is the chosen value
  done(result: string | null): void // null = cancelled; '' = confirmed without input
}

let current: Ask | null = null
const listeners = new Set<() => void>()
const show = (a: Ask | null) => { current = a; listeners.forEach(l => l()) }

/** Resolves true when the user confirms. */
export function confirmDialog(o: { title: string; body?: string; confirm: string; danger?: boolean }): Promise<boolean> {
  return new Promise(resolve => show({ ...o, done: r => resolve(r !== null) }))
}

/** Resolves the entered text (trimmed), or null when cancelled. */
export function promptDialog(o: { title: string; label: string; value?: string; confirm: string; body?: string; danger?: boolean; maxLength?: number }): Promise<string | null> {
  return new Promise(resolve => show({ ...o, input: { value: o.value ?? '', label: o.label, maxLength: o.maxLength }, done: r => resolve(r === null ? null : r.trim()) }))
}

/** Resolves the chosen option's value, or null when cancelled. */
export function choiceDialog(o: { title: string; body?: string; confirm: string; choices: { value: string; label: string }[]; value: string }): Promise<string | null> {
  return new Promise(resolve => show({ ...o, input: { value: o.value, label: '' }, done: resolve }))
}

export function DialogHost() {
  const ask = useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l) }, () => current)
  const [value, setValue] = useState('')
  const box = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (!ask) return
    setValue(ask.input?.value ?? '')
    requestAnimationFrame(() => box.current?.querySelector<HTMLElement>(ask.choices ? 'input:checked' : ask.input ? 'input' : 'button[type=submit]')?.focus())
  }, [ask])
  if (!ask) return null
  const close = (r: string | null) => { show(null); ask.done(r) }
  const submit = (e: FormEvent) => { e.preventDefault(); if (!ask.input || value.trim()) close(ask.input ? value : '') }
  return (
    <div className="dialog-back" onMouseDown={e => { if (e.target === e.currentTarget) close(null) }}>
      <form ref={box} className="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title" onSubmit={submit}
        onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); close(null) } }}>
        <h2 id="dialog-title">{ask.title}</h2>
        {ask.body && <p>{ask.body}</p>}
        {ask.choices ? (
          <fieldset className="choices" aria-label={ask.title}>
            {ask.choices.map(c => (
              <label key={c.value}><input type="radio" name="choice" value={c.value} checked={value === c.value} onChange={() => setValue(c.value)} /> {c.label}</label>
            ))}
          </fieldset>
        ) : ask.input && <label>{ask.input.label}<input value={value} onChange={e => setValue(e.target.value)} maxLength={ask.input.maxLength ?? 80} /></label>}
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={() => close(null)}>{t('Cancel')}</button>
          <button type="submit" className={`send${ask.danger ? ' danger-fill' : ''}`} disabled={!!ask.input && !value.trim()}>{ask.confirm}</button>
        </div>
      </form>
    </div>
  )
}
