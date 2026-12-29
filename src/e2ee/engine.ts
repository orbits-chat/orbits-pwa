// E2EE conversations (CG 13, docs/e2ee-devices.md): the server only orders commits and stores ciphertext. This keeps
// one MLS group per conversation, processes the timeline strictly in seq order, seals outgoing Plain messages, and
// keeps each group's devices in line with the server's device list once people have checked safety numbers.
import { fromBinary, toBinary } from '@bufbuild/protobuf'
import type { Op } from '../api/socket'
import { Error_Code, type MlsWelcome, type ServerFrame } from '../gen/orbits/v1/frame_pb'
import { Conversation_Kind, Membership_Change, PlainSchema, type Conversation, type Event, type Plain } from '../gen/orbits/v1/timeline_pb'
import { ApiError } from '../api/errors'
import { t } from '../i18n'
import type { LocalDb } from '../store/db'
import * as mls from './mls'

export interface EngineDeps {
  db: Pick<LocalDb, 'secretGet' | 'secretPut' | 'secretDelete' | 'secretKeys'>
  request(op: Op): Promise<ServerFrame['body']>
  me(): { userId: bigint; deviceId: bigint }
  conv(id: string): Conversation | undefined
  notice(msg: string): void
}

/** A device the server lists that this device has not approved yet (its user's safety number must be checked). */
export interface PendingDevice { userId: bigint; deviceId: bigint }

const KEY_PACKAGES = 30
const pad = (seq: bigint) => seq.toString().padStart(20, '0')
const randomU64 = () => crypto.getRandomValues(new BigUint64Array(1))[0]
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0))
const te = new TextEncoder()
const td = new TextDecoder()
const dkey = (userId: bigint, deviceId: bigint) => `${userId}:${deviceId}`

interface GroupRecord { state: mls.GroupState; processed: bigint }

/**
 * A user's safety number: 60 digits from the identity keys of all their devices. Both sides compute it from the
 * server's device list; if the server lied to one of them (an inserted device), the numbers differ.
 */
export async function safetyNumber(devices: { deviceId: bigint; key: string }[]): Promise<string> {
  const list = [...devices].sort((a, b) => (a.deviceId < b.deviceId ? -1 : 1)).map(d => `${d.deviceId}:${d.key}`).join('\n')
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(`orbits-safety-v1\n${list}`)))
  let n = 0n
  for (const b of h) n = (n << 8n) | BigInt(b)
  return (n % 10n ** 60n).toString().padStart(60, '0').replace(/(\d{5})(?=\d)/g, '$1 ')
}

export class E2ee {
  private locks = new Map<string, Promise<unknown>>()
  private ready?: Promise<mls.IdentityKey>
  /** The server's device list: `${user}:${device}` -> identity key (base64), for users we asked about. */
  private directory = new Map<string, string>()
  private known = new Set<bigint>() // users whose devices are in `directory`
  private joinAsked = new Set<string>()
  private rosters = new Map<string, bigint[]>() // only conversations without inline member IDs

  constructor(private d: EngineDeps) {
    mls.setVerifier(async (who, key) => {
      if (!this.known.has(who.userId)) await this.refreshDevices([who.userId]).catch(() => {})
      return this.directory.get(dkey(who.userId, who.deviceId)) === b64(key)
    })
  }

  /** Runs MLS work for one conversation at a time: the group state must advance in exactly one order. */
  private lock<T>(convId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(convId) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    this.locks.set(convId, next)
    return next
  }

  // ---- storage (every value sealed by LocalDb)

  private async loadGroup(convId: string): Promise<GroupRecord | null> {
    const b = await this.d.db.secretGet(`grp:${convId}`)
    if (!b) return null
    const processed = new DataView(b.buffer, b.byteOffset).getBigUint64(0)
    return { processed, state: mls.decodeState(b.subarray(8)) }
  }

  /** State and processed seq in one record, so they can never disagree after a crash (CG 13 Storage). */
  private async saveGroup(convId: string, rec: GroupRecord) {
    const s = mls.encodeState(rec.state)
    const b = new Uint8Array(8 + s.length)
    new DataView(b.buffer).setBigUint64(0, rec.processed)
    b.set(s, 8)
    await this.d.db.secretPut(`grp:${convId}`, b)
  }

  async hasGroup(convId: string) { return !!(await this.d.db.secretGet(`grp:${convId}`)) }

  /** The last seq applied to this conversation's group; null if this device is not in it. */
  async processedSeq(convId: string): Promise<bigint | null> {
    return (await this.loadGroup(convId))?.processed ?? null
  }

  private async keepKey(k: mls.KeyMaterial) {
    await this.d.db.secretPut(`kp:${k.ref}`, te.encode(JSON.stringify({ ref: k.ref, pub: b64(k.pub), priv: b64(k.priv) })))
  }

  private async findKey(ref: string): Promise<mls.KeyMaterial | null> {
    const b = await this.d.db.secretGet(`kp:${ref}`)
    if (!b) return null
    const j = JSON.parse(td.decode(b))
    return { ref: j.ref, pub: unb64(j.pub), priv: unb64(j.priv) }
  }

  /** Plaintexts already decrypted for a conversation (forward secrecy: they cannot be decrypted again). */
  async plaintexts(convId: string): Promise<Map<bigint, Plain>> {
    const out = new Map<bigint, Plain>()
    for (const k of await this.d.db.secretKeys(`pt:${convId}:`)) {
      const b = await this.d.db.secretGet(k)
      if (b) out.set(BigInt(k.slice(k.lastIndexOf(':') + 1)), fromBinary(PlainSchema, b))
    }
    return out
  }

  /** One stored plaintext, if this device decrypted (or sent) that event. */
  async plaintext(convId: string, seq: bigint): Promise<Plain | undefined> {
    const b = await this.d.db.secretGet(`pt:${convId}:${pad(seq)}`)
    return b ? fromBinary(PlainSchema, b) : undefined
  }

  // ---- this device: identity key and KeyPackages

  private identity() { const m = this.d.me(); return mls.identityOf(m.userId, m.deviceId) }

  /** The device's lifelong identity key; made, kept and published once (PublishIdentityKey). */
  private identityKey(): Promise<mls.IdentityKey> {
    this.ready ??= (async () => {
      const kept = await this.d.db.secretGet('idkey')
      let key: mls.IdentityKey
      if (kept) {
        const j = JSON.parse(td.decode(kept))
        key = { publicKey: unb64(j.pub), signKey: unb64(j.sign) }
      } else {
        key = await mls.newIdentityKey()
        await this.d.db.secretPut('idkey', te.encode(JSON.stringify({ pub: b64(key.publicKey), sign: b64(key.signKey) })))
      }
      if (!(await this.d.db.secretGet('idkey-published'))) {
        await this.d.request({ case: 'publishIdentityKey', value: { signatureKey: key.publicKey } })
        await this.d.db.secretPut('idkey-published', new Uint8Array([1]))
      }
      return key
    })()
    this.ready.catch(() => { this.ready = undefined }) // offline: try again on the next connect
    return this.ready
  }

  /** On every connect: identity published, KeyPackages uploaded once per device (plus a last-resort one). */
  async onConnected() {
    this.rosters.clear()
    const key = await this.identityKey()
    // our own other devices as they are now are ours; one that signs in later must be approved from here
    const me = this.d.me().userId
    if (!(await this.d.db.secretGet(`seen:${me}`))) { await this.refreshDevices([me]); await this.firstContact(me) }
    if (await this.d.db.secretGet('kp-uploaded')) return
    const wires: Uint8Array[] = []
    for (let i = 0; i < KEY_PACKAGES; i++) {
      const k = await mls.newKeyPackage(this.identity(), key)
      await this.keepKey(k.keep)
      wires.push(k.wire)
    }
    const last = await mls.newKeyPackage(this.identity(), key)
    await this.keepKey(last.keep)
    await this.d.request({ case: 'uploadKeyPackages', value: { keyPackages: wires, lastResort: last.wire } })
    await this.d.db.secretPut('kp-uploaded', new Uint8Array([1]))
  }

  /** One consumed: put one back. */
  private async replenish() {
    const k = await mls.newKeyPackage(this.identity(), await this.identityKey())
    await this.keepKey(k.keep)
    await this.d.request({ case: 'uploadKeyPackages', value: { keyPackages: [k.wire] } }).catch(() => {})
  }

  // ---- the device directory (ListUserDevices, DeviceAdded, DeviceRemoved)

  /** Reloads these users' devices and identity keys from the server, consuming nothing. */
  async refreshDevices(userIds: bigint[]) {
    const ids = [...new Set(userIds)]
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100)
      const b = await this.d.request({ case: 'listUserDevices', value: { userIds: chunk } })
      if (b.case !== 'userDevices') throw new Error('Missing device directory')
      for (const u of chunk) {
        for (const k of [...this.directory.keys()]) if (k.startsWith(`${u}:`)) this.directory.delete(k)
        this.known.add(u)
      }
      for (const dv of b.value.devices) if (dv.signatureKey.length) this.directory.set(dkey(dv.userId, dv.deviceId), b64(dv.signatureKey))
    }
  }

  deviceAdded(userId: bigint, deviceId: bigint, key: Uint8Array) {
    if (key.length) this.directory.set(dkey(userId, deviceId), b64(key))
  }

  deviceRemoved(userId: bigint, deviceId: bigint) {
    this.directory.delete(dkey(userId, deviceId))
  }

  devicesOf(userId: bigint): { deviceId: bigint; key: string }[] {
    return [...this.directory].filter(([k]) => k.startsWith(`${userId}:`)).map(([k, key]) => ({ deviceId: BigInt(k.split(':')[1]), key }))
  }

  // ---- safety numbers and approvals

  async safetyNumber(userId: bigint) { return safetyNumber(this.devicesOf(userId)) }

  /** 'verified': the number matches what the user confirmed; 'changed': it moved since; else 'unverified'. */
  async verification(userId: bigint): Promise<'verified' | 'changed' | 'unverified'> {
    const b = await this.d.db.secretGet(`verified:${userId}`)
    if (!b) return 'unverified'
    return td.decode(b) === (await this.safetyNumber(userId)) ? 'verified' : 'changed'
  }

  /** The user compared the number in person: remember it, and approve every device it covers. */
  async markVerified(userId: bigint) {
    await this.d.db.secretPut(`verified:${userId}`, te.encode(await this.safetyNumber(userId)))
    for (const dv of this.devicesOf(userId)) await this.d.db.secretPut(`approved:${dkey(userId, dv.deviceId)}`, te.encode(dv.key))
  }

  /**
   * Approved: a device with exactly this identity key may be added to our groups. Trust on first use: the devices
   * listed when this device first meets a user are taken as theirs; any device that appears after that waits for
   * the user to check the safety number (markVerified). Comparing numbers also covers that first meeting.
   */
  private async approved(userId: bigint, deviceId: bigint, key: string, alreadyInGroup: boolean): Promise<boolean> {
    if (userId === this.d.me().userId && deviceId === this.d.me().deviceId) return true
    const b = await this.d.db.secretGet(`approved:${dkey(userId, deviceId)}`)
    if (b) return td.decode(b) === key
    // Welcome recipients may know the member through the group without a local first-contact record.
    if (alreadyInGroup || !(await this.firstContact(userId))) return false
    return this.devicesOf(userId).some(dv => dv.deviceId === deviceId && dv.key === key)
  }

  /** The first time this device meets a user: their listed devices are approved. False if met before. */
  private async firstContact(userId: bigint): Promise<boolean> {
    if (await this.d.db.secretGet(`seen:${userId}`)) return false
    await this.d.db.secretPut(`seen:${userId}`, new Uint8Array([1]))
    for (const dv of this.devicesOf(userId)) await this.d.db.secretPut(`approved:${dkey(userId, dv.deviceId)}`, te.encode(dv.key))
    return true
  }

  membersOf(conv: Conversation): bigint[] {
    if (conv.memberIds.length) return conv.memberIds
    const ids = this.rosters.get(String(conv.id))
    return ids?.length === conv.memberCount ? ids : []
  }

  forgetMembers(id: string) { this.rosters.delete(id) }

  private async loadMembers(conv: Conversation): Promise<bigint[]> {
    const cached = this.membersOf(conv)
    if (cached.length || !conv.memberCount) return cached
    const convId = String(conv.id)
    const loading: bigint[] = []
    this.rosters.set(convId, loading)
    const ids: bigint[] = []
    let afterId = 0n
    do {
      const b = await this.d.request({ case: 'listConversationMembers', value: { conversationId: conv.id, afterId, limit: 500 } })
      if (b.case !== 'conversationMembers') throw new Error('Missing conversation members')
      for (const id of b.value.userIds) {
        if (id <= (ids.at(-1) ?? 0n) || ids.length >= conv.memberCount) throw new Error('Invalid member page')
        ids.push(id)
      }
      afterId = b.value.nextAfterId
      if (afterId && (!b.value.userIds.length || afterId !== ids.at(-1))) throw new Error('Invalid member cursor')
    } while (afterId)
    // Never interpret a partial snapshot as mass removal.
    if (ids.length !== conv.memberCount || !ids.includes(this.d.me().userId)) throw new Error('Incomplete conversation membership')
    if (this.rosters.get(convId) !== loading) throw new Error('Membership changed during lookup')
    this.rosters.set(convId, ids)
    return ids
  }

  /** Devices of members of these E2EE conversations that are listed but not approved, and so not added. */
  async pendingDevices(convIds: string[]): Promise<PendingDevice[]> {
    const out = new Map<string, PendingDevice>()
    for (const convId of convIds) {
      const rec = await this.loadGroup(convId)
      const conv = this.d.conv(convId)
      const members = conv ? this.membersOf(conv) : []
      if (!rec || !members.length) continue
      const leaves = mls.leaves(rec.state)
      const users = new Set(leaves.map(l => l.userId))
      const inGroup = new Set(leaves.map(l => dkey(l.userId, l.deviceId)))
      for (const u of members) {
        for (const dv of this.devicesOf(u)) {
          const k = dkey(u, dv.deviceId)
          if (!inGroup.has(k) && !(await this.approved(u, dv.deviceId, dv.key, users.has(u)))) out.set(k, { userId: u, deviceId: dv.deviceId })
        }
      }
    }
    return [...out.values()]
  }

  // ---- joining and creating

  /** A Welcome from our mailbox: join, persist, then acknowledge (CG 13). Returns the conversation id. */
  async onWelcome(w: MlsWelcome): Promise<string | null> {
    const convId = String(w.conversationId)
    return this.lock(convId, async () => {
      const current = await this.loadGroup(convId)
      let joined = !!current && mls.epochOf(current.state) >= w.epoch
      const conv = this.d.conv(convId)
      if (!joined && conv?.e2ee && !conv.memberIds.length) {
        // Verify a large Welcome against batched directory reads, not one RPC per leaf.
        await this.refreshDevices(await this.loadMembers(conv))
      }
      for (const ref of joined ? [] : mls.welcomeRefs(w.welcome)) {
        const key = await this.findKey(ref)
        if (!key) continue
        const state = await mls.join(w.welcome, key).catch(() => undefined)
        if (!state || mls.epochOf(state) !== w.epoch) break
        // A storage failure must leave the Welcome unacknowledged for the next connection.
        await this.saveGroup(convId, { state, processed: 0n })
        await this.d.db.secretDelete(`bootstrap:${convId}`)
        joined = true
        void this.replenish().catch(() => {})
        break
      }
      // acknowledged either way: a Welcome we cannot use will not get better by keeping it
      await this.d.request({ case: 'ackWelcomes', value: { ids: [w.id] } }).catch(() => {})
      if (!joined) { this.d.notice(t('Could not open the invite to the encrypted conversation')); return null }
      return convId
    })
  }

  /** Not in this conversation's group (a new device, or lost state): ask its members to add us, once a session. */
  async requestJoin(convId: string) {
    if (this.joinAsked.has(convId) || (await this.hasGroup(convId))) return
    this.joinAsked.add(convId)
    try {
      await this.identityKey() // members check our KeyPackages against the published key
      await this.d.request({ case: 'requestJoin', value: { conversationId: BigInt(convId) } })
    } catch { this.joinAsked.delete(convId) }
  }

  /** Creates an E2EE conversation and its MLS group with the approved devices of the members. */
  async create(v: { kind: Conversation_Kind; name: string; topic?: string; memberIds: bigint[]; workspaceId: bigint }): Promise<Conversation> {
    const b = await this.d.request({ case: 'createConversation', value: { ...v, e2ee: true } })
    if (b.case !== 'conversations' || !b.value.conversations[0]) throw new Error('conversation not created')
    const conv = b.value.conversations[0]
    if (!(await this.bootstrap(conv, true))) await this.requestJoin(String(conv.id))
    return conv
  }

  /** Reserve the first epoch before making a new group usable. A retry must submit the exact same commit. */
  async bootstrap(conv: Conversation, allowNew = false): Promise<boolean> {
    const convId = String(conv.id)
    const slot = `bootstrap:${convId}`
    return this.lock(convId, async () => {
      if (await this.hasGroup(convId)) {
        await this.d.db.secretDelete(slot)
        return true
      }
      const kept = await this.d.db.secretGet(slot)
      let pending: { id: string; state: string; commit: string }
      if (kept) {
        pending = JSON.parse(td.decode(kept))
      } else {
        // Epoch zero with history may belong to a legacy client. Don't create an unrelated group over it.
        if (!allowNew || conv.mlsEpoch !== 0n || conv.lastSeq !== 0n) return false
        const own = await mls.newKeyPackage(this.identity(), await this.identityKey())
        const initial = await mls.createGroupWith(conv.id, own.keep, [])
        const first = await mls.addMembers(initial.state, [])
        pending = { id: String(randomU64() || 1n), state: b64(mls.encodeState(first.state)), commit: b64(first.commit) }
        await this.d.db.secretPut(slot, te.encode(JSON.stringify(pending)))
      }
      try {
        const response = await this.d.request({ case: 'submitCommit', value: {
          conversationId: conv.id, clientMsgId: BigInt(pending.id),
          commit: { epoch: 0n, commit: unb64(pending.commit) }, welcomeDeviceIds: [],
        } })
        if (response.case !== 'sendResult' || response.value.conversationId !== conv.id) throw new Error('invalid commit response')
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== Error_Code.EPOCH_CONFLICT) throw e
        await this.d.db.secretDelete(slot)
        return false
      }
      await this.saveGroup(convId, { state: mls.decodeState(unb64(pending.state)), processed: 0n })
      await this.d.db.secretDelete(slot)
      return true
    })
  }

  /**
   * Brings the group in line with the server's device list (docs/e2ee-devices.md 4.4): adds approved devices of
   * members that are missing, removes leaves of devices that signed out or of people who left. One commit. The
   * group must be at the server's epoch (process the timeline first); EPOCH_CONFLICT says it was not.
   * Removals are done by the member with the lowest user id (or a device of the same user); adds by whoever
   * approved them. Races end in EPOCH_CONFLICT; the next reconcile finds nothing left to do.
   */
  async reconcile(convId: string, refresh = false): Promise<void> {
    await this.lock(convId, async () => {
      const conv = this.d.conv(convId)
      if (!conv?.e2ee) return
      const rec = await this.loadGroup(convId)
      if (!rec) return
      const members = await this.loadMembers(conv)
      if (!members.length) return
      await this.refreshDevices(refresh ? members : members.filter(u => !this.known.has(u)))
      const me = this.d.me()
      const memberSet = new Set(members)
      const leaves = mls.leaves(rec.state)
      const inGroup = new Set(leaves.map(l => dkey(l.userId, l.deviceId)))
      const usersInGroup = new Set(leaves.map(l => l.userId))
      const lowest = members.reduce((a, b) => (a < b ? a : b))
      const remove = leaves.filter(l => {
        if (l.userId === me.userId && l.deviceId === me.deviceId) return false
        const gone = !memberSet.has(l.userId) || this.directory.get(dkey(l.userId, l.deviceId)) !== b64(l.key)
        return gone && (l.userId === me.userId || lowest === me.userId)
      })
      const want: { userId: bigint; deviceId: bigint; key: string }[] = []
      for (const u of members) {
        for (const dv of this.devicesOf(u)) {
          if (!inGroup.has(dkey(u, dv.deviceId)) && (await this.approved(u, dv.deviceId, dv.key, usersInGroup.has(u)))) want.push({ userId: u, ...dv })
        }
      }
      if (!remove.length && !want.length) return
      const wires: Uint8Array[] = []
      const deviceIds: bigint[] = []
      if (want.length) {
        // claim takes one KeyPackage from every device of these users; keep the wanted ones whose key matches
        const users = [...new Set(want.map(w => w.userId))]
        const items = []
        for (let i = 0; i < users.length; i += 100) {
          const kb = await this.d.request({ case: 'claimKeyPackages', value: { userIds: users.slice(i, i + 100) } })
          if (kb.case !== 'keyPackages') throw new Error('Missing key packages')
          items.push(...kb.value.items)
        }
        for (const w of want) {
          const item = items.find(i => i.userId === w.userId && i.deviceId === w.deviceId)
          const who = item && mls.keyPackageIdentity(item.keyPackage)
          if (!item || !who || who.deviceId !== w.deviceId || b64(who.key) !== w.key) {
            if (item) this.d.notice(t('A device key from the server does not match its published identity key. That device was not added.'))
            continue
          }
          wires.push(item.keyPackage)
          deviceIds.push(w.deviceId)
        }
      }
      if (!wires.length && !remove.length) return
      const r = await mls.addMembers(rec.state, wires, remove.map(l => l.leaf))
      if (!conv.memberIds.length && this.rosters.get(convId) !== members) return
      // Let reconcileE2ee catch up and retry if another member committed first.
      await this.d.request({ case: 'submitCommit', value: {
        conversationId: conv.id, clientMsgId: randomU64(), commit: { epoch: mls.epochOf(rec.state), commit: r.commit },
        welcome: r.welcome, welcomeDeviceIds: r.welcome ? deviceIds : [],
      } })
      await this.saveGroup(convId, { state: r.state, processed: rec.processed })
    })
  }

  // ---- the timeline

  /**
   * Applies commits and decrypts messages in seq order, from the last processed seq up to the gap-free `events`.
   * Returns the plaintexts found, by seq, and whether membership changed (then reconcile). Without a group
   * (Welcome not here yet) nothing advances.
   */
  async process(convId: string, events: Event[]): Promise<{ plains: Map<bigint, Plain>; membership: boolean; commits: boolean }> {
    return this.lock(convId, async () => {
      const plains = new Map<bigint, Plain>()
      let membership = false
      let commits = false
      const rec = await this.loadGroup(convId)
      if (!rec) return { plains, membership, commits }
      let { state, processed } = rec
      const me = this.d.me()
      const bySeq = new Map(events.map(e => [e.seq, e]))
      for (const e of [...events].sort((a, b) => (a.seq < b.seq ? -1 : 1))) {
        if (e.seq <= processed) continue
        if (e.seq !== processed + 1n) break // a gap: wait for Sync to fill it
        const b = e.body
        if (b.case === 'mlsCommit') {
          const epoch = mls.epochOf(state)
          if (b.value.epoch === epoch) {
            try { state = (await mls.process(state, b.value.commit)).state; commits = true } catch (err) { console.warn('commit rejected', e.seq, err) }
          } else if (b.value.epoch > epoch) {
            break // cannot happen in a gap-free timeline; stop rather than corrupt the state
          } // older: already in our state (our own commit, or before we joined)
        } else if (b.case === 'ciphertext') {
          let bytes: Uint8Array | undefined
          if (e.senderDeviceId === me.deviceId) {
            bytes = await this.d.db.secretGet(`own:${e.clientMsgId}`) // MLS cannot decrypt our own messages
          } else {
            try {
              const r = await mls.process(state, b.value.mlsMessage)
              state = r.state
              bytes = r.plaintext
            } catch { /* from before we joined, or for another epoch: shown as undecryptable */ }
          }
          if (bytes) {
            await this.d.db.secretPut(`pt:${convId}:${pad(e.seq)}`, bytes)
            try {
              const plain = fromBinary(PlainSchema, bytes)
              plains.set(e.seq, plain)
              if (plain.kind.case === 'delete' && bySeq.get(plain.kind.value.targetSeq)?.senderId === e.senderId) {
                await this.d.db.secretDelete(`pt:${convId}:${pad(plain.kind.value.targetSeq)}`)
              }
            } catch { /* not a Plain */ }
          }
        } else if (b.case === 'redacted' && b.value.moderationReason) {
          await this.d.db.secretDelete(`pt:${convId}:${pad(b.value.targetSeq || e.seq)}`)
        } else if (b.case === 'membership' && b.value.change !== Membership_Change.CHANGE_UNSPECIFIED) {
          membership = true
        }
        processed = e.seq
      }
      if (processed !== rec.processed) await this.saveGroup(convId, { state, processed })
      return { plains, membership, commits }
    })
  }

  // ---- sending

  /** Encrypts a Plain for the conversation's current epoch; our own copy is kept to show the echo. */
  async seal(convId: string, clientMsgId: bigint, plain: Plain): Promise<{ epoch: bigint; mlsMessage: Uint8Array }> {
    return this.lock(convId, async () => {
      const rec = await this.loadGroup(convId)
      if (!rec || mls.epochOf(rec.state) === 0n) throw new ApiError(Error_Code.INVALID, t('This device is not in this encrypted conversation yet'))
      const bytes = toBinary(PlainSchema, plain)
      const r = await mls.encrypt(rec.state, bytes)
      await this.d.db.secretPut(`own:${clientMsgId}`, bytes)
      await this.saveGroup(convId, { state: r.state, processed: rec.processed })
      return { epoch: mls.epochOf(r.state), mlsMessage: r.message }
    })
  }
}

/** An event shown as its decrypted meaning; the stored event keeps the ciphertext. */
export function withPlain(e: Event, plain: Plain): Event {
  return { ...e, body: { case: 'plain', value: plain } }
}
