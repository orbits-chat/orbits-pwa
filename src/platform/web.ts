import { openDB } from 'idb'
import type { OpenTarget, Platform, PushSubscriptionInfo } from './index'

function deviceName(): string {
  const ua = navigator.userAgent
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
  const os = /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? (/iPhone|iPad/.test(ua) ? 'iOS' : 'macOS') : /Android/.test(ua) ? 'Android' : /Linux/.test(ua) ? 'Linux' : 'unknown OS'
  return `${browser} on ${os}`
}

const isActive = () => document.visibilityState === 'visible' && document.hasFocus()

function listen(target: EventTarget, events: string[], cb: () => void): () => void {
  events.forEach(e => target.addEventListener(e, cb, { passive: true }))
  return () => events.forEach(e => target.removeEventListener(e, cb))
}

// The service worker: offline app shell and Web Push (GUIDE 5, 8). Same file in dev and production.
const swReady: Promise<ServiceWorkerRegistration | null> = 'serviceWorker' in navigator
  ? navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(() => navigator.serviceWorker.ready).catch(() => null)
  : Promise.resolve(null)

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

function b64url(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4))
  return Uint8Array.from(b, c => c.charCodeAt(0))
}

async function subscribe(vapidPublicKey: string): Promise<PushSubscriptionInfo | null> {
  if (!pushSupported() || Notification.permission !== 'granted') return null
  const reg = await swReady
  if (!reg) throw new Error('Service worker registration failed')
  const key = b64url(vapidPublicKey)
  let sub = await reg.pushManager.getSubscription()
  // a subscription made for another server key cannot be reused
  const old = sub?.options.applicationServerKey
  if (sub && (!old || old.byteLength !== key.byteLength || !new Uint8Array(old).every((b, i) => b === key[i]))) { await sub.unsubscribe(); sub = null }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  return {
    channel: 'WEB_PUSH',
    endpoint: sub.endpoint,
    p256dh: new Uint8Array(sub.getKey('p256dh')!),
    auth: new Uint8Array(sub.getKey('auth')!),
  }
}

function openTargetFromUrl(): OpenTarget | null {
  const q = new URLSearchParams(location.search)
  const convId = q.get('c')
  if (!convId || !/^\d+$/.test(convId)) return null
  history.replaceState(null, '', location.pathname) // consume the deep link
  const seq = q.get('seq') ?? undefined, thread = q.get('thread') ?? undefined
  return { convId, seq: seq && /^\d+$/.test(seq) ? seq : undefined, thread: thread && /^\d+$/.test(thread) ? thread : undefined }
}

export const webPlatform: Platform = {
  apiBase: '',
  wsUrl: () => `${location.origin.replace(/^http/, 'ws')}/v1/ws`,
  getItem: k => localStorage.getItem(k),
  setItem: (k, v) => localStorage.setItem(k, v),
  removeItem: k => localStorage.removeItem(k),
  deviceName,
  isActive,
  onActiveChange: cb => {
    const off1 = listen(window, ['focus', 'blur'], () => cb(isActive()))
    const off2 = listen(document, ['visibilitychange'], () => cb(isActive()))
    return () => { off1(); off2() }
  },
  onOnline: cb => listen(window, ['online'], cb),
  openUrl: url => { window.open(url, '_blank', 'noopener,noreferrer') },
  saveFile: (blob, name) => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = name
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
  },
  push: {
    permission: () => (pushSupported() ? Notification.permission : 'unsupported'),
    requestPermission: () => Notification.requestPermission(),
    subscribe,
    unsubscribe: async () => {
      const reg = await swReady
      await (await reg?.pushManager.getSubscription())?.unsubscribe().catch(() => {})
    },
  },
  takeUrlParam: name => {
    const url = new URL(location.href)
    const v = url.searchParams.get(name)
    if (v === null) return null
    url.searchParams.delete(name)
    history.replaceState(null, '', url.pathname + url.search)
    return v
  },
  appLink: p => location.origin + p,
  exclusive: name => {
    let release = () => {}
    const abort = new AbortController()
    const acquired = new Promise<void>(resolve => {
      if (!navigator.locks) return resolve() // no Web Locks: assume a single tab
      navigator.locks.request(name, { signal: abort.signal }, () => {
        resolve()
        return new Promise<void>(done => { release = done }) // held until released or the tab closes
      }).catch(() => {}) // aborted while waiting
    })
    return { acquired, release: () => { abort.abort(); release() } }
  },
  shareSession: sess => {
    void openDB('orbits-sw', 1, { upgrade: db => { db.createObjectStore('kv') } })
      .then(async db => { await (sess ? db.put('kv', sess, 'session') : db.delete('kv', 'session')); db.close() })
  },
  onDecryptRequest: cb => {
    if (!('serviceWorker' in navigator)) return () => {}
    const onMsg = (e: MessageEvent) => {
      const d = e.data as { type?: string; convId?: string; seq?: string } | null
      if (d?.type !== 'decrypt' || !d.convId || !d.seq || !e.ports[0]) return
      const port = e.ports[0]
      cb(d.convId, BigInt(d.seq)).then(text => port.postMessage({ text }), () => port.postMessage({ text: undefined }))
    }
    navigator.serviceWorker.addEventListener('message', onMsg)
    return () => navigator.serviceWorker.removeEventListener('message', onMsg)
  },
  clearNotifications: tag => {
    void swReady.then(reg => reg?.getNotifications({ tag }).then(ns => ns.forEach(n => n.close())))
  },
  onOpenConversation: cb => {
    const initial = openTargetFromUrl()
    if (initial) queueMicrotask(() => cb(initial))
    if (!('serviceWorker' in navigator)) return () => {}
    const onMsg = (e: MessageEvent) => {
      const d = e.data as (OpenTarget & { type?: string }) | null
      if (d?.type !== 'open' || !/^\d+$/.test(d.convId)) return
      cb({ convId: d.convId, seq: d.seq && /^\d+$/.test(d.seq) ? d.seq : undefined,
        thread: d.thread && /^\d+$/.test(d.thread) ? d.thread : undefined })
      e.ports[0]?.postMessage('opened')
    }
    navigator.serviceWorker.addEventListener('message', onMsg)
    return () => navigator.serviceWorker.removeEventListener('message', onMsg)
  },
  setBadge: n => {
    const nav = navigator as Navigator & { setAppBadge?(n: number): Promise<void>; clearAppBadge?(): Promise<void> }
    if (n > 0) nav.setAppBadge?.(n).catch(() => {})
    else nav.clearAppBadge?.().catch(() => {})
  },
}
