import { useEffect, useRef, useState } from 'react'
import { rest } from '../api/rest'
import { LinkPreviewRequestSchema, LinkPreviewSchema } from '../gen/orbits/v1/timeline_pb'
import { firstPreviewUrl } from '../lib/text'

// Small, session-memory cache: no remote image request is made by the browser.
const previews = new Map<string, ReturnType<typeof fetchPreview>>()
function fetchPreview(convId: string, url: string) {
  return rest('POST', '/v1/link-preview', LinkPreviewSchema, {
    schema: LinkPreviewRequestSchema, value: { conversationId: BigInt(convId), url },
  })
}

export function LinkThumbnail({ text, convId }: { text: string; convId: string }) {
  const url = firstPreviewUrl(text)
  return url ? <Thumbnail key={url} url={url} convId={convId} /> : null
}

function Thumbnail({ url, convId }: { url: string; convId: string }) {
  const box = useRef<HTMLDivElement>(null)
  const [preview, setPreview] = useState<{ title: string; src?: string }>()
  useEffect(() => {
    let live = true
    let src: string | undefined
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      observer.disconnect()
      const key = `${convId}:${url}`
      let request = previews.get(key)
      if (!request) {
        request = fetchPreview(convId, url)
        if (previews.size >= 80) previews.delete(previews.keys().next().value!)
        previews.set(key, request)
        request.catch(() => { if (previews.get(key) === request) previews.delete(key) })
      }
      request.then(p => {
        if (!live) return
        if (p.image.length && /^image\/(jpeg|png|webp|gif|avif)$/.test(p.imageMime)) {
          src = URL.createObjectURL(new Blob([new Uint8Array(p.image)], { type: p.imageMime }))
        }
        if (src || p.title) setPreview({ title: p.title, src })
      }, () => {})
    })
    if (box.current) observer.observe(box.current)
    return () => { live = false; observer.disconnect(); if (src) URL.revokeObjectURL(src) }
  }, [convId, url])
  return <div ref={box} className="link-thumbnail">{preview && <a href={url} target="_blank" rel="noopener noreferrer nofollow">
    {preview.src && <img src={preview.src} alt="" onError={e => { e.currentTarget.hidden = true }} />}
    <div>{preview.title && <b>{preview.title}</b>}<small>{new URL(url).hostname}</small></div>
  </a>}</div>
}
