import { useEffect, useRef, useState } from 'react'
import { fileUrl } from '../api/upload'
import { openFile } from '../e2ee/files'
import { t } from '../i18n'
import type { Attachment } from '../gen/orbits/v1/timeline_pb'
import { blurhashUrl, fit, formatSize } from '../lib/media'
import { platform } from '../platform'
import { notice } from '../store/client'

const SHOWABLE = /^image\/(png|jpeg|gif|webp|avif|bmp)$/

const encrypted = (a: Attachment) => !!a.key?.key.length

// Decrypted files by upload id: fetched and decrypted once per session, kept in memory only, never stored in clear.
const opened = new Map<string, Promise<Blob>>()
const urls = new Map<string, Promise<string>>()

/** An E2EE attachment (or its thumbnail): download the ciphertext, decrypt it with the key from the message. */
function decryptedBlob(a: Attachment, thumb: boolean): Promise<Blob> {
  const useThumb = thumb && !!a.thumbnailUploadId
  const id = useThumb ? a.thumbnailUploadId : a.uploadId
  const k = String(id)
  let p = opened.get(k)
  if (!p) {
    p = (async () => {
      const res = await fetch(await fileUrl(id))
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const plain = await openFile(await res.arrayBuffer(), useThumb ? a.key!.thumbnailKey : a.key!.key, useThumb ? a.key!.thumbnailNonce : a.key!.nonce)
      return new Blob([plain], { type: useThumb ? 'image/webp' : a.mime })
    })()
    p.catch(() => opened.delete(k))
    opened.set(k, p)
  }
  return p
}

/** A blob: URL for showing it (the CSP allows blob: images, not fetching blob: URLs, so saving uses the Blob). */
function decryptedUrl(a: Attachment, thumb: boolean): Promise<string> {
  const k = `${a.uploadId}:${thumb}`
  let p = urls.get(k)
  if (!p) {
    p = decryptedBlob(a, thumb).then(b => URL.createObjectURL(b))
    p.catch(() => urls.delete(k))
    urls.set(k, p)
  }
  return p
}

/** Fetches a short-lived URL (decrypted for E2EE) once the element scrolls into view. */
function useVisibleUrl(uploadId: bigint, a?: Attachment, thumb = false) {
  const ref = useRef<HTMLDivElement>(null)
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el || uploadId === 0n) return
    let live = true
    const io = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting)) return
      io.disconnect()
      ;(a && encrypted(a) ? decryptedUrl(a, thumb) : fileUrl(uploadId)).then(u => live && setUrl(u), () => live && setFailed(true))
    }, { rootMargin: '400px' })
    io.observe(el)
    return () => { live = false; io.disconnect() }
  }, [uploadId])
  return { ref, url, failed }
}

async function openOriginal(a: Attachment) {
  try {
    if (encrypted(a)) platform.saveFile(await decryptedBlob(a, false), a.name)
    else platform.openUrl(await fileUrl(a.uploadId))
  } catch (e) {
    notice(e instanceof Error ? e.message : String(e))
  }
}

function ImageAttachment({ a, onOpen }: { a: Attachment; onOpen(): void }) {
  // the server never transcodes; show the client-made thumbnail when there is one
  const { ref, url, failed } = useVisibleUrl(a.thumbnailUploadId || a.uploadId, a, true)
  const [loaded, setLoaded] = useState(false)
  const [broken, setBroken] = useState(false)
  const box = a.width && a.height ? fit(a.width, a.height, 360, 280) : { w: 240, h: 180 }
  const placeholder = a.width && a.height ? blurhashUrl(a.blurhash, a.width, a.height) : undefined
  return (
    <div ref={ref} className="att-img" style={{ width: box.w, height: box.h, backgroundImage: placeholder ? `url(${placeholder})` : undefined }}>
      {url && !failed && !broken && (
        <button onClick={onOpen} aria-label={t('View {name} larger', { name: a.name })}>
          <img src={url} alt={a.name} width={box.w} height={box.h} onLoad={() => setLoaded(true)} onError={() => setBroken(true)} className={loaded ? 'in' : ''} />
        </button>
      )}
      {(failed || broken) && <span className="att-fail">{t('Could not load the image')}</span>}
    </div>
  )
}

function FileCard({ a }: { a: Attachment }) {
  const ext = (a.name.split('.').pop() ?? '').slice(0, 4).toUpperCase() || 'FILE'
  return (
    <button className="file" onClick={() => void openOriginal(a)} title={t('Download')}>
      <span className="fi">{ext}</span>
      <span className="file-meta"><b>{a.name}</b><small>{formatSize(a.size)} · {t('Download')}</small></span>
    </button>
  )
}

export function Attachments({ list }: { list: Attachment[] }) {
  const [open, setOpen] = useState<Attachment>()
  if (list.length === 0) return null
  return (
    <div className="atts">
      {list.map(a => (SHOWABLE.test(a.mime)
        ? <ImageAttachment key={String(a.uploadId)} a={a} onOpen={() => setOpen(a)} />
        : <FileCard key={String(a.uploadId)} a={a} />))}
      {open && <Lightbox a={open} onClose={() => setOpen(undefined)} />}
    </div>
  )
}

function Lightbox({ a, onClose }: { a: Attachment; onClose(): void }) {
  const [url, setUrl] = useState<string>()
  useEffect(() => { (encrypted(a) ? decryptedUrl(a, false) : fileUrl(a.uploadId)).then(setUrl, () => onClose()) }, [a, onClose])
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [onClose])
  return (
    <div className="lightbox" role="dialog" aria-label={a.name} onClick={onClose}>
      {url && <img src={url} alt={a.name} onClick={e => e.stopPropagation()} />}
      <div className="lb-bar" onClick={e => e.stopPropagation()}>
        <span>{a.name} · {formatSize(a.size)}</span>
        <button onClick={() => void openOriginal(a)}>{encrypted(a) ? t('Save') : t('Open original')}</button>
        <button onClick={onClose} aria-label={t('Close')}>✕</button>
      </div>
    </div>
  )
}
