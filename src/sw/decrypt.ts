// Decrypting an E2EE push in the service worker when no tab is open (GUIDE 5, 9): the same engine and sealed store
// as the page, talking to the server over POST /v1/rpc. The caller holds the E2EE lock, so only this advances the
// MLS state; what it decrypts is stored, and the page shows it later without decrypting again.
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import { ApiError } from '../api/errors'
import type { Op } from '../api/socket'
import { ClientFrameSchema, ServerFrameSchema, Error_Code, type ServerFrame } from '../gen/orbits/v1/frame_pb'
import type { Plain } from '../gen/orbits/v1/timeline_pb'
import { E2ee } from '../e2ee/engine'
import { LocalDb } from '../store/db'
import { t } from '../i18n'

/** What the page shares with the worker (it cannot read localStorage). */
export interface SwSession { token: string; userId: string; deviceId: string; locale?: string }

async function rpc(token: string, op: Op): Promise<ServerFrame['body']> {
  const res = await fetch('/v1/rpc', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-protobuf', Accept: 'application/x-protobuf' },
    body: toBinary(ClientFrameSchema, create(ClientFrameSchema, { reqId: 1n, op })),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new ApiError(Error_Code.INTERNAL, `HTTP ${res.status}`, res.status)
  const f = fromBinary(ServerFrameSchema, new Uint8Array(await res.arrayBuffer()))
  if (f.body.case === 'error') throw new ApiError(f.body.value.code, f.body.value.message)
  return f.body
}

/** The decrypted meaning of one event: from the store, or by catching the group up to it. */
export async function decryptEvent(s: SwSession, convId: string, seq: bigint): Promise<Plain | undefined> {
  const db = await LocalDb.open(BigInt(s.userId))
  try {
    const convs = new Map((await db.loadConvs()).map(c => [String(c.id), c]))
    const engine = new E2ee({
      db, request: op => rpc(s.token, op),
      me: () => ({ userId: BigInt(s.userId), deviceId: BigInt(s.deviceId) }),
      conv: id => convs.get(id), notice: () => {},
    })
    const have = await engine.plaintext(convId, seq)
    if (have) return have
    let cursor = await engine.processedSeq(convId)
    if (cursor === null) return undefined // this device is not in the group
    for (let round = 0; round < 10 && cursor < seq; round++) {
      const b = await rpc(s.token, { case: 'sync', value: { cursors: [{ conversationId: BigInt(convId), lastSeq: cursor }] } })
      if (b.case !== 'events' || b.value.events.length === 0) break
      await db.saveEvents(b.value.events) // the page finds them cached
      const { plains } = await engine.process(convId, b.value.events)
      if (plains.has(seq)) return plains.get(seq)
      cursor = b.value.events[b.value.events.length - 1].seq
      if (!b.value.hasMore) break
    }
    return engine.plaintext(convId, seq)
  } finally {
    db.close()
  }
}

/** One line for a notification; null for what is not worth showing (edits, reactions, ...). */
export function previewOf(p: Plain | undefined): string | null {
  if (p?.kind.case !== 'message') return null
  const c = p.kind.value.content
  return c?.text || (c?.attachments.length ? t('📎 Attachment') : null)
}
