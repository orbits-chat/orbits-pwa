import { create, fromBinary, toBinary, type MessageInitShape } from '@bufbuild/protobuf'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ClientFrameSchema, ServerFrameSchema } from '../gen/orbits/v1/frame_pb'
import { Socket } from './socket'

vi.mock('../platform', () => ({ platform: { wsUrl: () => 'ws://test' } }))

let dials: FakeWebSocket[], hangNext: boolean
/** Answers after 50 ms, unless its network path died silently. */
class FakeWebSocket {
  static OPEN = 1
  readyState = 0; dead = false; binaryType = ''
  onopen?: (() => void) | null; onmessage?: ((e: { data: ArrayBuffer }) => void) | null; onclose?: unknown
  constructor() {
    dials.push(this)
    if (hangNext) { hangNext = false; return }
    setTimeout(() => { this.readyState = 1; this.onopen?.() }, 50)
  }
  send(bytes: Uint8Array) {
    const { reqId, op } = fromBinary(ClientFrameSchema, bytes)
    setTimeout(() => {
      if (this.dead || !reqId) return
      const body: MessageInitShape<typeof ServerFrameSchema>['body'] = op.case === 'auth' ? { case: 'ready' as const, value: {} } : op.case === 'ping' ? { case: 'pong' as const, value: {} }
        : { case: 'sendResult' as const, value: { seq: 1n } }
      this.onmessage?.({ data: new Uint8Array(toBinary(ServerFrameSchema, create(ServerFrameSchema, { reqId, body }))).buffer })
    }, 50)
  }
  close() {}
}

let socket: Socket, delivered: number | undefined
function deliver() {
  const start = Date.now()
  delivered = undefined
  const attempt = () => void socket.request({ case: 'send', value: {} }).then(() => { delivered ??= Date.now() - start }, () => {})
  onReady = attempt
  attempt()
}
let onReady: () => void

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('WebSocket', FakeWebSocket)
  dials = []; hangNext = false; onReady = () => {}
  socket = new Socket('token', { onReady: () => onReady(), onPush() {}, onState() {}, onSessionEnded() {} })
  socket.connect()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(socket.state).toBe('online')
  expect(dials.length).toBe(1)
})
afterEach(() => { socket.close(); vi.useRealTimers(); vi.unstubAllGlobals() })

it('a message on a silently dead connection is delivered over a new one within five seconds', async () => {
  dials[0].dead = true
  deliver()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(delivered).toBeLessThan(5_000)
  expect(dials.length).toBe(2)
})

it('coming back to the app finds a dead connection before anything is sent', async () => {
  dials[0].dead = true
  socket.wake()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(socket.state).toBe('online')
  expect(dials.length).toBe(2)
})

it('a healthy connection survives waking and sending', async () => {
  socket.wake(); deliver()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(delivered).toBeLessThan(200)
  expect(dials.length).toBe(1)
})

it('a dial that hangs is given up, at once when waking', async () => {
  dials[0].dead = true; hangNext = true
  socket.wake()
  await vi.advanceTimersByTimeAsync(5_000) // dropped, and the next dial hangs
  expect(dials.length).toBe(2)
  await vi.advanceTimersByTimeAsync(3_000)
  socket.wake()
  await vi.advanceTimersByTimeAsync(200)
  expect(socket.state).toBe('online')

  dials[2].dead = true; hangNext = true
  socket.wake()
  await vi.advanceTimersByTimeAsync(4_000 + 650 + 10_000 + 1_300 + 200)
  expect(socket.state).toBe('online')
})
