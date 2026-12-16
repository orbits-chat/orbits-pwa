import { Error_Code } from '../gen/orbits/v1/frame_pb'
import { CreateUploadSchema, FileUrlSchema, UploadTicketSchema } from '../gen/orbits/v1/upload_pb'
import { ApiError, rest } from './rest'
import { t } from '../i18n'

/**
 * Uploads bytes (CG 9): the server signs a PUT URL, the bytes go straight to the object store.
 * XHR rather than fetch, for upload progress.
 */
export async function uploadBlob(blob: Blob, name: string, onProgress?: (fraction: number) => void, signal?: AbortSignal): Promise<bigint> {
  const ticket = await rest('POST', '/v1/uploads', UploadTicketSchema, {
    schema: CreateUploadSchema, value: { name, mime: blob.type || 'application/octet-stream', size: BigInt(blob.size) },
  })
  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', ticket.url)
    for (const [k, v] of Object.entries(ticket.headers)) xhr.setRequestHeader(k, v)
    xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress?.(e.loaded / e.total) }
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new ApiError(Error_Code.INTERNAL, t('Upload failed (HTTP {status})', { status: xhr.status }))))
    xhr.onerror = () => reject(new ApiError(Error_Code.CODE_UNSPECIFIED, t('Upload failed: cannot reach the storage')))
    xhr.onabort = () => reject(new ApiError(Error_Code.CODE_UNSPECIFIED, t('Upload cancelled')))
    signal?.addEventListener('abort', () => xhr.abort())
    xhr.send(blob)
  })
  return ticket.uploadId
}

// Download URLs expire (10 min on the server): keep them in memory only, never persisted (CG 9, 16).
const urls = new Map<string, { url: string; expiresAt: number; pending?: Promise<string> }>()

export function fileUrl(uploadId: bigint): Promise<string> {
  const k = String(uploadId)
  const hit = urls.get(k)
  if (hit?.pending) return hit.pending
  if (hit && hit.expiresAt - Date.now() > 60_000) return Promise.resolve(hit.url)
  const pending = rest('GET', `/v1/uploads/${k}`, FileUrlSchema).then(
    f => { urls.set(k, { url: f.url, expiresAt: Number(f.expiresAt) }); return f.url },
    e => { urls.delete(k); throw e },
  )
  urls.set(k, { url: '', expiresAt: 0, pending })
  return pending
}
