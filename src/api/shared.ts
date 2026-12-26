// One WebSocket per account and browser, shared by its tabs (GUIDE 3). The tab holding the lock `orbits-ws-<user>`
// owns the socket; the others send their requests through it on a BroadcastChannel and get every push, the
// connection state and Ready from it. When the owner closes, the next tab takes the lock and connects.
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import {
  ClientFrameSchema, Error_Code, PresenceStatus, ReadySchema, ServerFrameSchema, type Ready, type ServerFrame,
} from '../gen/orbits/v1/frame_pb'
import { platform } from '../platform'
import { ApiError } from './errors'
import { Socket, type ConnState, type Op } from './socket'

type Msg =
  | { t: 'hello'; from: string }
  | { t: 'state'; state: ConnState; ready?: Uint8Array }
  | { t: 'push'; frame: Uint8Array }
  | { t: 'ended'; reason: string }
  | { t: 'req'; from: string; id: number; op: Uint8Array; timeout: number }
  | { t: 'res'; to: string; id: number; frame?: Uint8Array; error?: { code: number; message: string } }
  | { t: 'fire'; from: string; op: Uint8Array }
  | { t: 'wake' }
  | { t: 'bye'; from: string }

interface Handlers {
  onReady(r: Ready): void
  onPush(f: ServerFrame): void
  onState(s: ConnState): void
  onSessionEnded(reason: string): void
}

const encodeOp = (op: Op) => toBinary(ClientFrameSchema, create(ClientFrameSchema, { reqId: 0n, op }))
const decodeOp = (b: Uint8Array) => fromBinary(ClientFrameSchema, b).op as Op
const VOTE_TTL = 3 * 60_000 // a tab that vanished without saying bye stops counting

export class SharedConnection {
  state: ConnState = 'offline'
  private readonly tabId = crypto.randomUUID()
  private ch?: BroadcastChannel
  private socket?: Socket // set while this tab owns the connection
  private lock?: { acquired: Promise<void>; release(): void }
  private nextId = 1
  private pending = new Map<number, { resolve(f: ServerFrame): void; reject(e: unknown): void; timer: number }>()
  private ready?: Ready
  // owner only: what each tab wants, merged into one request
  private subs = new Map<string, bigint[]>()
  private votes = new Map<string, { status: PresenceStatus; at: number }>()
  private sentStatus?: PresenceStatus
  private myVote?: Op
  private voteTimer?: number
  private closed = false
  private readonly onHide = () => this.post({ t: 'bye', from: this.tabId })

  constructor(private token: string, private userId: string, private h: Handlers) {}

  get owner() { return !!this.socket }

  connect() {
    if (typeof BroadcastChannel !== 'undefined') {
      this.ch = new BroadcastChannel(`orbits-ws-${this.userId}`)
      this.ch.onmessage = e => this.onMessage(e.data as Msg)
      this.post({ t: 'hello', from: this.tabId }) // the owner answers with the state
    }
    addEventListener('pagehide', this.onHide)
    this.lock = platform.exclusive(`orbits-ws-${this.userId}`)
    void this.lock.acquired.then(() => { if (!this.closed) this.takeOver() })
    // followers repeat their presence vote, so the owner can drop tabs that disappeared
    this.voteTimer = window.setInterval(() => {
      if (this.owner) this.applyPresence()
      else if (this.myVote) this.post({ t: 'fire', from: this.tabId, op: encodeOp(this.myVote) })
    }, 60_000)
  }

  wake() { if (this.socket) this.socket.wake(); else this.post({ t: 'wake' }) }

  close() {
    this.closed = true
    clearInterval(this.voteTimer)
    removeEventListener('pagehide', this.onHide)
    this.post({ t: 'bye', from: this.tabId })
    this.socket?.close()
    this.socket = undefined
    this.ch?.close()
    this.lock?.release()
    this.failPending()
  }

  request(op: Op, timeoutMs = 15_000): Promise<ServerFrame> {
    if (this.socket) return this.ownerRequest(this.tabId, op, timeoutMs)
    if (!this.ch || this.state !== 'online') return Promise.reject(new ApiError(Error_Code.CODE_UNSPECIFIED, 'offline'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => { this.pending.delete(id); reject(new ApiError(Error_Code.CODE_UNSPECIFIED, 'timeout')) }, timeoutMs + 1000)
      this.pending.set(id, { resolve, reject, timer })
      this.post({ t: 'req', from: this.tabId, id, op: encodeOp(op), timeout: timeoutMs })
    })
  }

  fire(op: Op) {
    if (op.case === 'setPresence') this.myVote = op
    if (this.socket) this.ownerFire(this.tabId, op)
    else this.post({ t: 'fire', from: this.tabId, op: encodeOp(op) })
  }

  // ---- this tab owns the socket

  private takeOver() {
    this.failPending() // requests sent to the previous owner will not be answered
    if (this.myVote?.case === 'setPresence') this.votes.set(this.tabId, { status: this.myVote.value.status as PresenceStatus, at: Date.now() })
    this.socket = new Socket(this.token, {
      onReady: r => {
        this.ready = r
        this.sentStatus = undefined
        this.h.onReady(r)
        this.post({ t: 'state', state: 'online', ready: toBinary(ReadySchema, r) })
        this.applyPresence()
      },
      onPush: f => {
        this.h.onPush(f)
        this.post({ t: 'push', frame: toBinary(ServerFrameSchema, f) })
      },
      onState: s => {
        this.setState(s)
        if (s !== 'online') this.post({ t: 'state', state: s })
      },
      onSessionEnded: reason => {
        this.post({ t: 'ended', reason })
        this.h.onSessionEnded(reason)
      },
    })
    this.socket.connect()
  }

  /** Presence subscriptions replace each other per connection: send the union of what the tabs want. */
  private ownerRequest(from: string, op: Op, timeoutMs: number): Promise<ServerFrame> {
    if (op.case === 'subscribePresence') {
      this.subs.set(from, (op.value.userIds ?? []) as bigint[])
      const all = [...new Set([...this.subs.values()].flat())].slice(0, 500)
      return this.socket!.request({ case: 'subscribePresence', value: { userIds: all } }, timeoutMs)
    }
    return this.socket!.request(op, timeoutMs)
  }

  /** The user is ONLINE if any tab is in use (CG 11): each tab votes, the owner sends the result. */
  private ownerFire(from: string, op: Op) {
    if (op.case === 'setPresence') {
      this.votes.set(from, { status: op.value.status as PresenceStatus, at: Date.now() })
      return this.applyPresence()
    }
    this.socket!.fire(op)
  }

  private applyPresence() {
    const now = Date.now()
    const live = [...this.votes].filter(([tab, v]) => tab === this.tabId || now - v.at < VOTE_TTL).map(([, v]) => v.status)
    if (!live.length || this.socket?.state !== 'online') return
    const status = live.includes(PresenceStatus.ONLINE) ? PresenceStatus.ONLINE : PresenceStatus.AWAY
    if (status === this.sentStatus) return
    this.sentStatus = status
    this.socket.fire({ case: 'setPresence', value: { status } })
  }

  // ---- the channel

  private post(m: Msg) { try { this.ch?.postMessage(m) } catch { /* closed */ } }

  private onMessage(m: Msg) {
    if (this.socket) return this.ownerMessage(m)
    switch (m.t) {
      case 'state': {
        const wasOnline = this.state === 'online'
        this.setState(m.state)
        if (m.state === 'online' && m.ready) this.ready = fromBinary(ReadySchema, m.ready)
        if (m.state === 'online' && !wasOnline && this.ready) {
          this.h.onReady(this.ready)
          if (this.myVote) this.post({ t: 'fire', from: this.tabId, op: encodeOp(this.myVote) })
        }
        if (m.state !== 'online') this.failPending()
        return
      }
      case 'push': return this.h.onPush(fromBinary(ServerFrameSchema, m.frame))
      case 'ended': return this.h.onSessionEnded(m.reason)
      case 'res': {
        if (m.to !== this.tabId) return
        const p = this.pending.get(m.id)
        if (!p) return
        this.pending.delete(m.id)
        clearTimeout(p.timer)
        if (m.error) p.reject(new ApiError(m.error.code, m.error.message))
        else p.resolve(fromBinary(ServerFrameSchema, m.frame!))
        return
      }
    }
  }

  private ownerMessage(m: Msg) {
    switch (m.t) {
      case 'hello':
        return this.post({ t: 'state', state: this.state, ready: this.state === 'online' && this.ready ? toBinary(ReadySchema, this.ready) : undefined })
      case 'req':
        this.ownerRequest(m.from, decodeOp(m.op), m.timeout).then(
          f => this.post({ t: 'res', to: m.from, id: m.id, frame: toBinary(ServerFrameSchema, f) }),
          e => this.post({ t: 'res', to: m.from, id: m.id, error: e instanceof ApiError ? { code: e.code, message: e.message } : { code: Error_Code.INTERNAL, message: String(e) } }),
        )
        return
      case 'fire': return this.ownerFire(m.from, decodeOp(m.op))
      case 'wake': return this.socket!.wake()
      case 'bye':
        this.subs.delete(m.from)
        this.votes.delete(m.from)
        return this.applyPresence()
    }
  }

  private setState(s: ConnState) {
    if (this.state === s) return
    this.state = s
    this.h.onState(s)
  }

  private failPending() {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new ApiError(Error_Code.CODE_UNSPECIFIED, 'disconnected')) }
    this.pending.clear()
  }
}
