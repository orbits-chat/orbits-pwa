import { decode, encode } from 'blurhash'

export interface ImageMeta {
  width: number
  height: number
  blurhash: string
  thumbnail?: Blob // only when the original is big enough to be worth it
}

const THUMB_MAX = 720
const MAX_DECODE_PIXELS = 50_000_000 // don't decode huge images in the tab (CG 16)

/** Fits (w, h) into a box of `max` on the longer side, never upscaling. */
export function fit(w: number, h: number, maxW: number, maxH = maxW): { w: number; h: number } {
  const s = Math.min(1, maxW / w, maxH / h)
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) }
}

/** Width, height, blurhash and a WebP thumbnail, all computed locally; the server never transcodes (CG 9). */
export async function prepareImage(file: Blob): Promise<ImageMeta | null> {
  let bmp: ImageBitmap
  try { bmp = await createImageBitmap(file) } catch { return null }
  try {
    const { width, height } = bmp
    if (width * height > MAX_DECODE_PIXELS) return { width, height, blurhash: '' }
    const small = fit(width, height, 32)
    const c = new OffscreenCanvas(small.w, small.h)
    const ctx = c.getContext('2d')!
    ctx.drawImage(bmp, 0, 0, small.w, small.h)
    const blurhash = encode(ctx.getImageData(0, 0, small.w, small.h).data, small.w, small.h, 4, 3)
    let thumbnail: Blob | undefined
    // animated GIFs keep their original (a thumbnail would freeze them)
    if (file.type !== 'image/gif' && (width > THUMB_MAX || height > THUMB_MAX || file.size > 300_000)) {
      const t = fit(width, height, THUMB_MAX)
      const tc = new OffscreenCanvas(t.w, t.h)
      tc.getContext('2d')!.drawImage(bmp, 0, 0, t.w, t.h)
      thumbnail = await tc.convertToBlob({ type: 'image/webp', quality: 0.8 })
    }
    return { width, height, blurhash, thumbnail }
  } finally {
    bmp.close()
  }
}

/** A square, center-cropped 256px WebP for avatars. */
export async function squareAvatar(file: Blob, size = 256, type = 'image/webp'): Promise<Blob> {
  const bmp = await createImageBitmap(file)
  try {
    const side = Math.min(bmp.width, bmp.height)
    const c = new OffscreenCanvas(size, size)
    c.getContext('2d')!.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size)
    return await c.convertToBlob({ type, quality: 0.85 })
  } finally {
    bmp.close()
  }
}

export async function sha256(file: Blob): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))
}

const hashCache = new Map<string, string>()

/** A blurhash as a small data: URL, for the placeholder behind an image that is still loading. */
export function blurhashUrl(hash: string, w: number, h: number): string | undefined {
  if (!hash) return undefined
  const k = `${hash}:${w}:${h}`
  const hit = hashCache.get(k)
  if (hit) return hit
  try {
    const s = fit(w, h, 32)
    const pixels = decode(hash, s.w, s.h)
    const c = document.createElement('canvas')
    c.width = s.w
    c.height = s.h
    c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(pixels), s.w, s.h), 0, 0)
    const url = c.toDataURL()
    hashCache.set(k, url)
    return url
  } catch {
    return undefined
  }
}

export function formatSize(n: number | bigint): string {
  const v = Number(n)
  if (v < 1024) return `${v} B`
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`
  return `${(v / 1024 ** 3).toFixed(1)} GB`
}
