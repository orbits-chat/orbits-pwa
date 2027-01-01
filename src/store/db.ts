import { fromBinary, toBinary } from '@bufbuild/protobuf'
import { deleteDB, openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { BlockedUsersSchema, MembersSchema, MeSchema, WorkspacesSchema, type BlockedUsers, type Me, type Members, type Workspaces } from '../gen/orbits/v1/auth_pb'
import { ConversationSchema, EventSchema, type Conversation, type Event } from '../gen/orbits/v1/timeline_pb'

/** An unsent message (CG 8). Stored before the first attempt so a retry reuses the same client_msg_id. */
export interface OutboxItem {
  id: string // client_msg_id
  convId: string
  text: string // message or edit text
  createdAt: number
  state: 'pending' | 'sending' | 'sent' | 'failed'
  error?: string
  kind?: 'message' | 'edit' | 'delete' | 'reaction' | 'action' // missing: message (entries from before this field)
  threadRootSeq?: string
  replyToSeq?: string // the quoted message (ORB-49)
  workspaceAnswersSince?: string
  targetSeq?: string
  emoji?: string
  removed?: boolean
  actionId?: string
  value?: string
  mentions?: { userId?: string; channelId?: string; channel?: boolean; here?: boolean; offset: number; length: number }[]
  attachments?: OutboxAttachment[]
}

/** An attachment whose bytes are already uploaded; name/mime/size are for showing it while pending. */
export interface OutboxAttachment {
  uploadId: string
  name: string
  mime: string
  size: number
  width?: number
  height?: number
  blurhash?: string
  sha256?: Uint8Array
  thumbnailUploadId?: string
  key?: { key: Uint8Array; nonce: Uint8Array; thumbnailKey?: Uint8Array; thumbnailNonce?: Uint8Array } // E2EE only
}

interface Schema extends DBSchema {
  kv: { key: string; value: Uint8Array } // 'me', 'workspaces': the account, for starting offline
  convs: { key: string; value: Uint8Array }
  // key: [conversation id, seq zero-padded so string order = numeric order]
  events: { key: [string, string]; value: Uint8Array }
  outbox: { key: string; value: OutboxItem }
  // E2EE: MLS state, private KeyPackages and decrypted plaintext, each sealed with `wrap` (GUIDE 9)
  secrets: { key: string; value: Uint8Array }
  wrap: { key: string; value: CryptoKey } // non-extractable AES-GCM key: a copied database alone is useless
}

const pad = (seq: bigint) => seq.toString().padStart(20, '0')
// Keep the original store name so an upgrade does not lose local MLS keys or unsent messages.
const dbName = (userId: bigint) => `space-${userId}`

export class LocalDb {
  private constructor(private db: IDBPDatabase<Schema>, private wrapKey: CryptoKey) {}

  static async open(userId: bigint): Promise<LocalDb> {
    const db = await openDB<Schema>(dbName(userId), 3, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          db.createObjectStore('convs')
          db.createObjectStore('events')
          db.createObjectStore('outbox', { keyPath: 'id' })
        }
        if (oldVersion < 2) db.createObjectStore('kv')
        if (oldVersion < 3) { db.createObjectStore('secrets'); db.createObjectStore('wrap') }
      },
    })
    let key = await db.get('wrap', 'k')
    if (!key) {
      key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      await db.put('wrap', key, 'k')
    }
    return new LocalDb(db, key)
  }

  async secretGet(k: string): Promise<Uint8Array | undefined> {
    const sealed = await this.db.get('secrets', k)
    if (!sealed) return undefined
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.slice(0, 12) }, this.wrapKey, sealed.slice(12))
    return new Uint8Array(plain)
  }

  async secretPut(k: string, value: Uint8Array) {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.wrapKey, value as Uint8Array<ArrayBuffer>))
    const sealed = new Uint8Array(12 + ct.length)
    sealed.set(iv)
    sealed.set(ct, 12)
    await this.db.put('secrets', sealed, k)
  }

  secretDelete(k: string) { return this.db.delete('secrets', k) }

  /** Keys starting with prefix (e.g. every plaintext of a conversation). */
  async secretKeys(prefix: string): Promise<string[]> {
    return (await this.db.getAllKeys('secrets', IDBKeyRange.bound(prefix, prefix + '\uffff'))) as string[]
  }

  /** Sign-out wipes the local database (CG 16). */
  static async wipe(userId: bigint) {
    await deleteDB(dbName(userId)).catch(() => {})
  }

  close() { this.db.close() }

  async saveAccount(me: Me, workspaces: Workspaces) {
    const tx = this.db.transaction('kv', 'readwrite')
    await Promise.all([tx.store.put(toBinary(MeSchema, me), 'me'), tx.store.put(toBinary(WorkspacesSchema, workspaces), 'workspaces'), tx.done])
  }

  async loadAccount(): Promise<{ me: Me; workspaces: Workspaces } | null> {
    const [me, ws] = await Promise.all([this.db.get('kv', 'me'), this.db.get('kv', 'workspaces')])
    return me && ws ? { me: fromBinary(MeSchema, me), workspaces: fromBinary(WorkspacesSchema, ws) } : null
  }

  async saveBlocks(blocks: BlockedUsers) {
    await this.db.put('kv', toBinary(BlockedUsersSchema, blocks), 'blocks')
  }

  async loadBlocks(): Promise<BlockedUsers | undefined> {
    const b = await this.db.get('kv', 'blocks')
    return b ? fromBinary(BlockedUsersSchema, b) : undefined
  }

  async saveMembers(wsId: string, members: Members) {
    await this.db.put('kv', toBinary(MembersSchema, members), `members:${wsId}`)
  }

  async loadMembers(wsId: string): Promise<Members | null> {
    const b = await this.db.get('kv', `members:${wsId}`)
    return b ? fromBinary(MembersSchema, b) : null
  }

  async loadConvs(): Promise<Conversation[]> {
    return (await this.db.getAll('convs')).map(b => fromBinary(ConversationSchema, b))
  }

  async saveConvs(convs: Conversation[]) {
    const tx = this.db.transaction('convs', 'readwrite')
    await Promise.all([...convs.map(c => tx.store.put(toBinary(ConversationSchema, c), String(c.id))), tx.done])
  }

  async deleteConv(id: string) {
    await this.db.delete('convs', id)
    await this.clearEvents(id)
  }

  async loadEvents(convId: string): Promise<Event[]> {
    const range = IDBKeyRange.bound([convId, ''], [convId, '\uffff'])
    return (await this.db.getAll('events', range)).map(b => fromBinary(EventSchema, b))
  }

  async saveEvents(events: Event[]) {
    if (events.length === 0) return
    const tx = this.db.transaction('events', 'readwrite')
    await Promise.all([...events.map(e => tx.store.put(toBinary(EventSchema, e), [String(e.conversationId), pad(e.seq)])), tx.done])
  }

  async clearEvents(convId: string) {
    await this.db.delete('events', IDBKeyRange.bound([convId, ''], [convId, '\uffff']))
  }

  loadOutbox() { return this.db.getAll('outbox') }
  putOutbox(item: OutboxItem) { return this.db.put('outbox', item) }
  deleteOutbox(id: string) { return this.db.delete('outbox', id) }
}
