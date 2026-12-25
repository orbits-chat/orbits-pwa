import type { Content, Event } from '../gen/orbits/v1/timeline_pb'
import { Membership_Change } from '../gen/orbits/v1/timeline_pb'

export interface Msg {
  seq: bigint
  senderId: bigint
  senderDeviceId: bigint
  clientMsgId: bigint
  createdAt: bigint
  content?: Content
  edited: boolean
  deleted: boolean
  moderationReason?: string
  replyCount: number
  lastReplyAt: bigint
  /** emoji -> user ids (as strings) */
  reactions: Map<string, Set<string>>
  /** E2EE ciphertext this device has not (or cannot) decrypt */
  undecryptable?: boolean
  /** the message this one quotes (MessagePosted.reply_to_seq, ORB-49) */
  replyToSeq?: bigint
  /** membership line: joined/left/removed */
  system?: { change: Membership_Change; userId: bigint; actorId: bigint }
}

/**
 * Folds a conversation's events into the messages to show (CG 7). Pure: recomputed from all held events, so
 * edits, deletes and reactions that arrived before their target apply as soon as the target is loaded.
 * Thread replies are counted on their root, not shown in the main timeline.
 */
export function fold(events: Iterable<Event>): Msg[] {
  return foldAll(events).top
}

/** Like fold, plus the replies of each thread root (by root seq as string), oldest first. */
export function foldAll(events: Iterable<Event>): { top: Msg[]; bySeq: Map<bigint, Msg>; threads: Map<string, Msg[]> } {
  const sorted = [...events].sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0))
  const bySeq = new Map<bigint, Msg>()
  const top: Msg[] = []
  const deferred: Event[] = [] // targets events, applied after every message is known
  const replies: { m: Msg; root: bigint }[] = []

  for (const e of sorted) {
    const base = {
      seq: e.seq, senderId: e.senderId, senderDeviceId: e.senderDeviceId, clientMsgId: e.clientMsgId, createdAt: e.createdAt,
      edited: false, deleted: false, replyCount: 0, lastReplyAt: 0n, reactions: new Map<string, Set<string>>(),
    }
    const b = e.body
    if (b.case === 'plain') {
      const k = b.value.kind
      if (k.case === 'message') {
        const m: Msg = { ...base, content: k.value.content, replyToSeq: k.value.replyToSeq || undefined }
        bySeq.set(e.seq, m)
        if (k.value.threadRootSeq !== 0n) replies.push({ m, root: k.value.threadRootSeq })
        else top.push(m)
      } else if (k.case === 'edit' || k.case === 'delete' || k.case === 'reaction') {
        deferred.push(e)
      }
      // action: not shown
    } else if (b.case === 'redacted') {
      if (b.value.targetSeq) { deferred.push(e); continue }
      const m: Msg = { ...base, deleted: true, moderationReason: b.value.moderationReason || undefined }
      bySeq.set(e.seq, m)
      if (b.value.threadRootSeq) replies.push({ m, root: b.value.threadRootSeq })
      else top.push(m)
    } else if (b.case === 'membership') {
      top.push({ ...base, system: { change: b.value.change, userId: b.value.userId, actorId: b.value.actorId } })
    }
    else if (b.case === 'ciphertext') {
      // decrypted ones arrive here as plain (the store swaps them); what is left cannot be read on this device
      const m: Msg = { ...base, undecryptable: true }
      bySeq.set(e.seq, m)
      top.push(m)
    }
    // mls_commit: group changes, not shown
  }

  for (const e of deferred) {
    if (e.body.case === 'redacted') {
      const target = bySeq.get(e.body.value.targetSeq)
      if (target && e.body.value.moderationReason) {
        target.deleted = true
        target.content = undefined
        target.moderationReason = e.body.value.moderationReason
      }
    }
    if (e.body.case !== 'plain') continue
    const k = e.body.value.kind
    if (k.case === 'edit') {
      const t = bySeq.get(k.value.targetSeq)
      // only the original sender may edit; events are in seq order so the highest edit wins
      if (t && !t.deleted && t.senderId === e.senderId) { t.content = k.value.content; t.edited = true }
    } else if (k.case === 'delete') {
      const t = bySeq.get(k.value.targetSeq)
      // A decrypted peer event is not proof of moderator authority.
      if (t && t.senderId === e.senderId) { t.deleted = true; t.content = undefined }
    } else if (k.case === 'reaction') {
      const t = bySeq.get(k.value.targetSeq)
      if (!t || t.deleted) continue
      const who = String(e.senderId)
      let set = t.reactions.get(k.value.emoji)
      if (k.value.removed) {
        set?.delete(who)
        if (set && set.size === 0) t.reactions.delete(k.value.emoji)
      } else {
        if (!set) t.reactions.set(k.value.emoji, (set = new Set()))
        set.add(who)
      }
    }
  }

  const threads = new Map<string, Msg[]>()
  for (const { m, root: rootSeq } of replies) {
    if (m.deleted && !m.moderationReason) continue
    const root = bySeq.get(rootSeq)
    if (root) { root.replyCount++; if (m.createdAt > root.lastReplyAt) root.lastReplyAt = m.createdAt }
    const k = String(rootSeq)
    const thread = threads.get(k)
    if (thread) thread.push(m)
    else threads.set(k, [m])
  }
  return { top: top.filter(m => !m.deleted || m.replyCount > 0 || m.moderationReason), bySeq, threads }
}

/** A display-only filter: never drop stored events or disrupt thread roots and MLS ordering. */
export function visiblePosts(folded: ReturnType<typeof foldAll>, blocked: ReadonlyMap<bigint, unknown>) {
  if (!blocked.size) return folded
  function removeReactions(m: Msg) {
    if (!m.reactions.size) return m
    const reactions = new Map<string, Set<string>>()
    for (const [emoji, users] of m.reactions) {
      const visible = [...users].filter(id => !blocked.has(BigInt(id)))
      if (visible.length) reactions.set(emoji, new Set(visible))
    }
    return { ...m, reactions }
  }
  const threads = new Map([...folded.threads].map(([seq, replies]) => [seq, replies.filter(m => !blocked.has(m.senderId)).map(removeReactions)]))
  const top = folded.top.flatMap(m => {
    const replies = threads.get(String(m.seq))
    if (replies?.length) return [{ ...removeReactions(m), replyCount: replies.length, lastReplyAt: replies.at(-1)!.createdAt }]
    if (!m.system && (blocked.has(m.senderId) || (m.deleted && !m.moderationReason))) return []
    return [{ ...removeReactions(m), replyCount: 0, lastReplyAt: 0n }]
  })
  return { top, threads, bySeq: folded.bySeq }
}
