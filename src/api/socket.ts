import { create, fromBinary, toBinary, type MessageInitShape } from '@bufbuild/protobuf'
import { ClientFrameSchema, Error_Code, ServerFrameSchema, type Ready, type ServerFrame } from '../gen/orbits/v1/frame_pb'
import { platform } from '../platform'
import { ApiError } from './rest'

export type Op = NonNullable<MessageInitShape<typeof ClientFrameSchema>['op']>
export type ConnState = 'connecting' | 'online' | 'offline'

interface Pending { resolve(f: ServerFrame): void; reject(e: unknown): void; timer: number }

const TIMEOUT_MS = 15_000
const OPEN_MS = 10_000 // from dialing to Ready
const STALE_MS = 4_000 // a message or ping without any frame back for this long means the path is dead
const STUCK_MS = 3_000 // on wake, a dial older than this starts over

/**
 * One WebSocket per account (CG 4, 5): Auth first, a req_id map with timeouts, pushes to `onPush`,
 * reconnect with exponential backoff and jitter. Close code 1008 means the session is gone.
 */
export class Socket {
  state: ConnState = 'offline'
  private ws?: WebSocket
  private nextId = 1n
  private pending = new Map<bigint, Pending>()
  private attempt = 0
  private retryTimer?: number
  private healthyTimer?: number
  private openTimer?: number
  private dialedAt = 0
  private received = 0 // frames on this socket
  private closed = false

  constructor(
    private token: string,
    private handlers: {
      onReady(r: Ready): void
      onPush(f: ServerFrame): void
      onState(s: ConnState): void
      onSessionEnded(reason: string): void
    },
  ) {}

  connect() {
    if (this.closed || this.ws) return
    clearTimeout(this.retryTimer)
    this.setState('connecting')
    const ws = new WebSocket(platform.wsUrl())
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    this.dialedAt = performance.now()
    // The browser may keep dialing a dead route for minutes.
    this.openTimer = window.setTimeout(() => this.drop(ws), OPEN_MS)
    ws.onopen = () => {
      this.request({ case: 'auth', value: { token: this.token, protocolVersion: 1 } })
        .then(f => {
          if (f.body.case !== 'ready') throw new Error('expected Ready')
          clearTimeout(this.openTimer)
          this.setState('online')
          // backoff resets only after a healthy while, so a flapping server is not hammered
          this.healthyTimer = window.setTimeout(() => { this.attempt = 0 }, 10_000)
          this.heartbeat(ws)
          this.handlers.onReady(f.body.value)
        })
        .catch(() => ws.close())
    }
    ws.onmessage = e => {
      if (!(e.data instanceof ArrayBuffer)) return
      this.received++
      let f: ServerFrame
      try { f = fromBinary(ServerFrameSchema, new Uint8Array(e.data)) } catch { return }
      if (f.reqId === 0n) { this.handlers.onPush(f); return }
      const p = this.pending.get(f.reqId)
      if (!p) return // timed out already
      this.pending.delete(f.reqId)
      clearTimeout(p.timer)
      if (f.body.case === 'error') p.reject(new ApiError(f.body.value.code, f.body.value.message))
      else p.resolve(f)
    }
    ws.onclose = e => {
      this.ws = undefined
      clearTimeout(this.healthyTimer)
      clearTimeout(this.openTimer)
      this.failPending()
      if (e.code === 1008) {
        this.closed = true
        this.setState('offline')
        this.handlers.onSessionEnded(e.reason)
        return
      }
      this.setState('offline')
      this.scheduleReconnect()
    }
  }

  /**
   * Pages cannot see WebSocket pings, and a proxy can keep a dead connection open: ask with the Ping op every 25 s
   * and reconnect when no Pong comes back (CG 4).
   */
  private heartbeat(ws: WebSocket) {
    const timer = window.setInterval(() => {
      if (this.ws !== ws) return clearInterval(timer)
      this.probe(ws)
    }, 25_000)
  }

  private probe(ws: WebSocket) {
    this.request({ case: 'ping', value: {} }, STALE_MS).catch(() => this.drop(ws))
  }

  /** Gives up on a silent connection without waiting for a close handshake that may never come. */
  private drop(ws: WebSocket) {
    if (this.ws !== ws) return
    ws.onopen = ws.onclose = ws.onmessage = null
    ws.close()
    this.ws = undefined
    clearTimeout(this.healthyTimer)
    clearTimeout(this.openTimer)
    this.failPending()
    this.setState('offline')
    this.scheduleReconnect()
  }

  /** Network back or app in foreground: connect at once, or check that the open connection survived. */
  wake() {
    if (this.closed) return
    if (this.ws) {
      if (this.state === 'online') return this.probe(this.ws)
      if (performance.now() - this.dialedAt < STUCK_MS) return
      this.drop(this.ws)
    }
    this.attempt = 0
    this.connect()
  }

  close() {
    this.closed = true
    clearTimeout(this.retryTimer)
    clearTimeout(this.healthyTimer)
    clearTimeout(this.openTimer)
    this.ws?.close(1000)
    this.ws = undefined
    this.failPending()
  }

  /** Request with a response. Rejects with ApiError on an error frame, or on timeout/disconnect. */
  request(op: Op, timeoutMs = TIMEOUT_MS): Promise<ServerFrame> {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN || (this.state !== 'online' && op.case !== 'auth')) {
      return Promise.reject(new ApiError(Error_Code.CODE_UNSPECIFIED, 'offline'))
    }
    const reqId = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(reqId)
        reject(new ApiError(Error_Code.CODE_UNSPECIFIED, 'timeout'))
      }, timeoutMs)
      this.pending.set(reqId, { resolve, reject, timer })
      ws.send(toBinary(ClientFrameSchema, create(ClientFrameSchema, { reqId, op })))
      // Resending after a reconnect is safe: the server knows each message by its client_msg_id.
      const received = this.received
      if (op.case === 'send') window.setTimeout(() => { if (this.pending.has(reqId) && this.received === received) this.drop(ws) }, STALE_MS)
    })
  }

  /** Fire and forget (req_id 0): typing, presence, read marks. Dropped when offline. */
  fire(op: Op) {
    if (this.state !== 'online' || !this.ws) return
    this.ws.send(toBinary(ClientFrameSchema, create(ClientFrameSchema, { reqId: 0n, op })))
  }

  private setState(s: ConnState) {
    if (this.state === s) return
    this.state = s
    this.handlers.onState(s)
  }

  private failPending() {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new ApiError(Error_Code.CODE_UNSPECIFIED, 'disconnected'))
    }
    this.pending.clear()
  }

  private scheduleReconnect() {
    if (this.closed) return
    const base = Math.min(10_000, 500 * 2 ** this.attempt++)
    const delay = base * (0.7 + Math.random() * 0.6) // ±30 % jitter
    this.retryTimer = window.setTimeout(() => this.connect(), delay)
  }
}
