// Attachments in E2EE conversations (CG 9, 13): each file is encrypted with its own random AES-256-GCM key before
// it is uploaded. The key travels inside the encrypted message (Attachment.key); the server stores an opaque blob.

export interface Sealed { data: Uint8Array<ArrayBuffer>; key: Uint8Array; nonce: Uint8Array }

export async function sealFile(bytes: BufferSource): Promise<Sealed> {
  const raw = crypto.getRandomValues(new Uint8Array(32))
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt'])
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, bytes))
  return { data, key: raw, nonce }
}

export async function openFile(data: BufferSource, rawKey: Uint8Array, nonce: Uint8Array): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey('raw', rawKey as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['decrypt'])
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce as Uint8Array<ArrayBuffer> }, key, data)
}
