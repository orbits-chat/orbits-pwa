import { useEffect, useRef, useState } from 'react'
import { fileUrl } from '../api/upload'
import { openFile } from '../e2ee/files'
import { t } from '../i18n'
import type { Attachment } from '../gen/orbits/v1/timeline_pb'
import { blurhashUrl, fit, formatSize } from '../lib/media'
import { readDownload, startDownload } from './Downloads'

const SHOWABLE = /^image\/(png|jpeg|gif|webp|avif|bmp)$/

const encrypted = (a: Attachment) => !!a.key?.key.length

// Decrypted files by upload id: fetched and decrypted once per session, kept in memory only, never stored in clear.
const opened = new Map<string, Promise<Blob>>()
const urls = new Map<string, Promise<string>>()

/** An E2EE attachment (or its thumbnail): download the ciphertext, decrypt it with the key from the message. */
function decryptedBlob(a: Attachment, thumb: boolean, progress?: (fraction?: number) => void): Promise<Blob> {
  const useThumb = thumb && !!a.thumbnailUploadId
  const id = useThumb ? a.thumbnailUploadId : a.uploadId
  const k = String(id)
  let p = opened.get(k)
  if (!p) {
    p = (async () => {
      const url = await fileUrl(id)
      const data = await readDownload(url, useThumb ? 0n : a.size + 16n, progress ?? (() => {}))
      const plain = await openFile(await data.arrayBuffer(), useThumb ? a.key!.thumbnailKey : a.key!.key, useThumb ? a.key!.thumbnailNonce : a.key!.nonce)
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

function downloadOriginal(a: Attachment) {
  return startDownload(a.name, a.mime, async progress => encrypted(a)
    ? decryptedBlob(a, false, progress)
    : readDownload(await fileUrl(a.uploadId), a.size, progress))
}

/** One image, sized to its aspect ratio; `slide` fills a carousel slot instead and letterboxes the image. */
function ImageAttachment({ a, onOpen, slide = false }: { a: Attachment; onOpen(): void; slide?: boolean }) {
  // the server never transcodes; show the client-made thumbnail when there is one
  const { ref, url, failed } = useVisibleUrl(a.thumbnailUploadId || a.uploadId, a, true)
  const [loaded, setLoaded] = useState(false)
  const [broken, setBroken] = useState(false)
  const box = a.width && a.height ? fit(a.width, a.height, 360, 280) : { w: 240, h: 180 }
  const placeholder = a.width && a.height ? blurhashUrl(a.blurhash, a.width, a.height) : undefined
  return (
    <div ref={ref} className={`att-img${slide ? ' slide' : ''}`} style={{ ...(slide ? {} : { width: box.w, height: box.h }), backgroundImage: placeholder ? `url(${placeholder})` : undefined }}>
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
    <button className="file" onClick={() => void downloadOriginal(a)} title={t('Download')}>
      <span className="fi">{ext}</span>
      <span className="file-meta"><b>{a.name}</b><small>{formatSize(a.size)} · {t('Download')}</small></span>
    </button>
  )
}

export function Attachments({ list }: { list: Attachment[] }) {
  const [open, setOpen] = useState<number>()
  if (list.length === 0) return null
  const images = list.filter(a => SHOWABLE.test(a.mime))
  const files = list.filter(a => !SHOWABLE.test(a.mime))
  return (
    <div className="atts">
      {images.length > 1
        ? <ImageSlides images={images} onOpen={setOpen} />
        : images.map(a => <ImageAttachment key={String(a.uploadId)} a={a} onOpen={() => setOpen(0)} />)}
      {files.map(a => <FileCard key={String(a.uploadId)} a={a} />)}
      {open !== undefined && <Lightbox images={images} start={open} onClose={() => setOpen(undefined)} />}
    </div>
  )
}

/** ORB-48: a message's images one at a time; swipe or scroll sideways, or use the arrows. */
function ImageSlides({ images, onOpen }: { images: Attachment[]; onOpen(index: number): void }) {
  const track = useRef<HTMLDivElement>(null)
  const [index, setIndex] = useState(0)
  const last = images.length - 1
  const go = (i: number) => {
    const el = track.current
    if (el) el.scrollTo({ left: Math.max(0, Math.min(last, i)) * el.clientWidth, behavior: 'smooth' })
  }
  const onScroll = () => {
    const el = track.current
    if (el?.clientWidth) setIndex(Math.max(0, Math.min(last, Math.round(el.scrollLeft / el.clientWidth))))
  }
  return (
    <div className="att-slides" role="group" aria-label={t('{n} photos', { n: images.length })}
      onKeyDown={e => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); go(index + (e.key === 'ArrowRight' ? 1 : -1)) }
      }}>
      <div ref={track} className="att-track" onScroll={onScroll}>
        {images.map((a, i) => (
          <div key={String(a.uploadId)} className="att-slide" role="group" aria-label={t('Photo {i} of {n}', { i: i + 1, n: images.length })}>
            <ImageAttachment a={a} slide onOpen={() => onOpen(i)} />
          </div>
        ))}
      </div>
      {index > 0 && <button className="att-nav prev" onClick={() => go(index - 1)} aria-label={t('Previous photo')}>‹</button>}
      {index < last && <button className="att-nav next" onClick={() => go(index + 1)} aria-label={t('Next photo')}>›</button>}
      <span className="att-count" aria-live="polite">{index + 1} / {images.length}</span>
    </div>
  )
}

function Lightbox({ images, start, onClose }: { images: Attachment[]; start: number; onClose(): void }) {
  const [index, setIndex] = useState(start)
  const [url, setUrl] = useState<string>()
  const touch = useRef<number | undefined>(undefined)
  const a = images[index]
  const many = images.length > 1
  const go = (i: number) => setIndex(Math.max(0, Math.min(images.length - 1, i)))
  useEffect(() => {
    let live = true
    setUrl(undefined)
    ;(encrypted(a) ? decryptedUrl(a, false) : fileUrl(a.uploadId)).then(u => live && setUrl(u), () => live && onClose())
    return () => { live = false }
  }, [a, onClose])
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowRight') setIndex(i => Math.min(images.length - 1, i + 1))
      else if (e.key === 'ArrowLeft') setIndex(i => Math.max(0, i - 1))
    }
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [onClose, images.length])
  return (
    <div className="lightbox" role="dialog" aria-label={a.name} onClick={onClose}
      onTouchStart={e => { touch.current = e.touches[0]?.clientX }}
      onTouchEnd={e => {
        const from = touch.current, to = e.changedTouches[0]?.clientX
        touch.current = undefined
        if (from !== undefined && to !== undefined && Math.abs(to - from) > 50) go(index + (to < from ? 1 : -1))
      }}>
      {url && <img src={url} alt={a.name} onClick={e => e.stopPropagation()} />}
      {many && index > 0 && <button className="lb-nav prev" onClick={e => { e.stopPropagation(); go(index - 1) }} aria-label={t('Previous photo')}>‹</button>}
      {many && index < images.length - 1 && <button className="lb-nav next" onClick={e => { e.stopPropagation(); go(index + 1) }} aria-label={t('Next photo')}>›</button>}
      <div className="lb-bar" onClick={e => e.stopPropagation()}>
        <span>{many ? `${index + 1} / ${images.length} · ` : ''}{a.name} · {formatSize(a.size)}</span>
        <button onClick={() => { void downloadOriginal(a); onClose() }}>{t('Download')}</button>
        <button onClick={onClose} aria-label={t('Close')}>✕</button>
      </div>
    </div>
  )
}
