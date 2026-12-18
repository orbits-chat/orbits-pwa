import { useSyncExternalStore } from 'react'
import { t } from '../i18n'
import { platform } from '../platform'
import { notice } from '../store/client'

const MAX_BYTES = 128 * 1024 * 1024
const browserViewable = /^(image\/(jpeg|png|gif|webp|avif|bmp)|text\/plain)$/

type Download = {
  id: string; name: string; status: 'active' | 'done' | 'failed'; progress?: number; error?: string; token?: string; preview?: string
}
let rows: Download[] = []
const listeners = new Set<() => void>()
const subscribe = (cb: () => void) => { listeners.add(cb); return () => listeners.delete(cb) }
const publish = (next: Download[]) => { rows = next; listeners.forEach(cb => cb()) }
const patch = (id: string, fields: Partial<Download>) => publish(rows.map(row => row.id === id ? { ...row, ...fields } : row))
function dismiss(row: Download) {
  if (row.preview) URL.revokeObjectURL(row.preview)
  publish(rows.filter(r => r.id !== row.id))
}

/** Reports byte progress, with a hard cap even if Content-Length or encrypted metadata lies. */
export async function readDownload(url: string, expected: bigint, progress: (fraction?: number) => void): Promise<Blob> {
  if (expected > BigInt(MAX_BYTES)) throw new Error(t('This download exceeds 128 MiB.'))
  const res = await fetch(url)
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
  const length = Number(res.headers.get('content-length')) || Number(expected)
  const reader = res.body.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let bytes = 0
  try {
    if (length > MAX_BYTES) throw new Error(t('This download exceeds 128 MiB.'))
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > MAX_BYTES) throw new Error(t('This download exceeds 128 MiB.'))
      chunks.push(new Uint8Array(value))
      progress(length > 0 ? Math.min(.99, bytes / length) : undefined)
    }
    return new Blob(chunks)
  } finally { void reader.cancel().catch(() => {}) }
}

export function clearDownloads() {
  for (const row of rows) if (row.preview) URL.revokeObjectURL(row.preview)
  publish([])
}

export async function startDownload(name: string, mime: string, get: (progress: (fraction?: number) => void) => Promise<Blob>) {
  const id = crypto.randomUUID()
  if (rows.filter(row => row.status === 'active').length >= 4) { notice(t('Wait for an active download to finish.')); return }
  if (rows.length >= 8) dismiss(rows.find(row => row.status !== 'active')!)
  publish([...rows, { id, name, status: 'active' }])
  try {
    const data = await get(progress => { if (rows.some(row => row.id === id)) patch(id, { progress }) })
    if (!rows.some(row => row.id === id)) return
    if (platform.saveNativeDownload) {
      const token = await platform.saveNativeDownload(data, name)
      const pending = rows.find(row => row.id === id)
      if (!pending) return
      if (!token) { dismiss(pending); return }
      patch(id, { status: 'done', token })
    } else {
      platform.saveFile(data, name)
      const preview = browserViewable.test(mime) ? URL.createObjectURL(data.slice(0, data.size, mime)) : undefined
      patch(id, { status: 'done', preview })
    }
  } catch (error) { patch(id, { status: 'failed', error: error instanceof Error ? error.message : String(error) }) }
}

export function Downloads() {
  const downloads = useSyncExternalStore(subscribe, () => rows)
  if (!downloads.length) return null
  return <aside className="download-shelf" aria-label={t('Downloads')}>
    {downloads.map(row => <div className="download-status" key={row.id}>
      <div><strong>{row.name}</strong>
        {row.status === 'active' ? <progress max={1} value={row.progress} aria-label={t('Downloading {name}', { name: row.name })} />
          : row.status === 'failed' ? <small role="alert">{row.error}</small>
            : <small role="status">{row.token ? t('Download complete') : t('Sent to browser downloads')}</small>}
        {row.status === 'done' && <div className="row-inline">
          {row.preview && <a className="link" href={row.preview} target="_blank" rel="noopener noreferrer">{t('Open file')}</a>}
          {row.token && [false, true].map(folder => <button className="link" key={String(folder)} onClick={() => {
            void platform.openNativeDownload?.(row.token!, folder).catch(e => notice(e instanceof Error ? e.message : String(e)))
          }}>{folder ? t('Show in folder') : t('Open file')}</button>)}
        </div>}
      </div>
      {row.status !== 'active' && <button className="ghost" onClick={() => dismiss(row)} aria-label={t('Close')}>✕</button>}
    </div>)}
  </aside>
}
