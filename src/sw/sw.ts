// orbits service worker: offline app shell and Web Push (GUIDE 5, 8), and decrypting E2EE pushes (GUIDE 9).
// Built with the app into /sw.js (vite.config.ts) as one classic script.
import { openDB } from 'idb'
import { LocalDb } from '../store/db'
import { decryptEvent, previewOf, type SwSession } from './decrypt'
import { LOCALES, setLocale, t, type Locale } from '../i18n'

// Typed loosely: the DOM library is in scope for the app, the worker one is not.
interface ExtendableEvent extends Event { waitUntil(p: Promise<unknown>): void }
interface FetchEvent extends ExtendableEvent { request: Request; respondWith(r: Promise<Response>): void }
interface PushEvent extends ExtendableEvent { data: { json(): unknown } | null }
interface NotificationEvent extends ExtendableEvent { notification: Notification & { data: Payload } }
interface WindowClient { url: string; focused: boolean; visibilityState: string; postMessage(m: unknown, t?: Transferable[]): void; focus(): Promise<unknown> }
const sw = self as unknown as {
  addEventListener(type: string, fn: (e: never) => void): void
  skipWaiting(): Promise<void>
  registration: ServiceWorkerRegistration & { showNotification(title: string, o: NotificationOptions & { renotify?: boolean }): Promise<void> }
  clients: { matchAll(o: object): Promise<WindowClient[]>; claim(): Promise<void>; openWindow(url: string): Promise<unknown> }
  navigator: Navigator & { setAppBadge?(n: number): Promise<void> }
}

/** PushPayload as JSON: lowerCamelCase, int64 as strings, defaults left out (notify.proto). */
interface Payload {
  kind?: string; workspaceId?: string; conversationId?: string; seq?: string; senderId?: string
  title?: string; body?: string; badge?: number; collapseKey?: string; silent?: boolean; highPriority?: boolean; e2ee?: boolean
  threadRootSeq?: string // thread reply or thread-only read (ORB-44)
}

const SHELL = 'orbits-shell-v1'
// never cached: the API and everything the server renders itself
const SERVER = /^\/(v1|oauth|admin|reset-password|onboarding\/workspace|health)(\/|$)/

// Precache index.html and the hashed assets it references, so the app opens offline after the first visit.
sw.addEventListener('install', (event: ExtendableEvent) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL)
    try {
      const res = await fetch('/', { cache: 'no-cache' })
      if (!res.ok) return
      const html = await res.clone().text()
      await cache.put('/', res)
      await cache.addAll([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(m => m[1]))
    } catch { /* offline install: runtime caching fills in later */ }
  })())
  void sw.skipWaiting()
})

sw.addEventListener('activate', (event: ExtendableEvent) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== SHELL) await caches.delete(k)
    await sw.clients.claim()
  })())
})

sw.addEventListener('fetch', (event: FetchEvent) => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== location.origin || SERVER.test(url.pathname)) return
  if (req.mode === 'navigate') {
    // network first, so a new deploy shows up at once; the cached shell when offline
    event.respondWith((async () => {
      try {
        const res = await fetch(req)
        if (res.ok && url.pathname === '/') await (await caches.open(SHELL)).put('/', res.clone())
        return res
      } catch {
        return (await caches.match('/')) ?? Response.error()
      }
    })())
    return
  }
  if (url.pathname.startsWith('/assets/')) {
    // hashed file names: cache first, forever
    event.respondWith((async () => {
      const hit = await caches.match(req)
      if (hit) return hit
      const res = await fetch(req)
      if (res.ok) await (await caches.open(SHELL)).put(req, res.clone())
      return res
    })())
  }
})

// ---- Web Push

sw.addEventListener('push', (event: PushEvent) => {
  let p: Payload = {}
  try { p = (event.data?.json() ?? {}) as Payload } catch { /* content-free push */ }
  event.waitUntil(handlePush(p))
})

async function setBadge(n?: number) {
  await sw.navigator.setAppBadge?.(Number(n || 0)).catch(() => {})
}

async function handlePush(p: Payload) {
  const s = await session().catch(() => undefined)
  if (s?.locale && (LOCALES as readonly string[]).includes(s.locale)) setLocale(s.locale as Locale) // the account's language
  const tag = p.collapseKey || (p.conversationId ? `c:${p.conversationId}` : 'orbits')
  if (p.kind === 'RETRACT' || p.kind === 'READ') {
    for (const n of await sw.registration.getNotifications({ tag })) {
      const shown = n.data as Payload | undefined
      const upTo = !p.seq || Number(shown?.seq ?? 0) <= Number(p.seq)
      // a thread read leaves the conversation's other notifications
      if (p.kind === 'READ' && p.threadRootSeq) { if (shown?.threadRootSeq === p.threadRootSeq && upTo) n.close() }
      else if (p.kind === 'READ' || upTo) n.close()
    }
    return setBadge(p.badge)
  }
  if (p.silent || p.kind === 'SCOPES_CHANGED') return setBadge(p.badge)
  // an open, focused window already shows everything live
  const wins = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true })
  if (wins.some(w => w.focused && w.visibilityState === 'visible')) return setBadge(p.badge)
  let { title, body } = p
  if (p.e2ee && p.conversationId && p.seq) {
    const shown = await e2eePreview(p, wins).catch(() => null)
    if (shown === 'hide') return setBadge(p.badge) // decrypted: an edit or a reaction, nothing to show
    if (shown) ({ title, body } = shown)
  }
  await sw.registration.showNotification(title || 'orbits', {
    body: body || (p.e2ee ? t('New encrypted message') : t('New message')),
    tag,
    renotify: true,
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-72.png',
    requireInteraction: !!p.highPriority && p.kind === 'ACTION_REQUIRED',
    data: p,
  })
  await setBadge(p.badge)
}

// ---- E2EE previews: pushes carry no content (D7); decrypt the event to show it

const meta = () => openDB('orbits-sw', 1, { upgrade: db => { db.createObjectStore('kv') } })

async function session(): Promise<SwSession | undefined> {
  return (await meta()).get('kv', 'session') as Promise<SwSession | undefined>
}

/**
 * The MLS state must advance in one place (GUIDE 5). With a tab holding the E2EE lock, ask that tab (it receives
 * the event anyway); without one, take the lock and decrypt here.
 */
async function e2eePreview(p: Payload, wins: WindowClient[]): Promise<{ title: string; body: string } | 'hide' | null> {
  const s = await session()
  if (!s) return null
  const convId = p.conversationId!
  const seq = BigInt(p.seq!)
  let text: string | null | undefined
  const locked = await navigator.locks.request(`orbits-e2ee-${s.userId}`, { ifAvailable: true }, async lock => {
    if (!lock) return false
    text = previewOf(await decryptEvent(s, convId, seq))
    return true
  })
  if (!locked) text = await askTab(wins, convId, p.seq!)
  if (text === null) return 'hide'
  if (text === undefined) return null
  return { title: await titleFor(s, p), body: text.slice(0, 200) }
}

/** A tab owns the MLS state: it decrypts the event and answers on a message channel (within 6 s). */
function askTab(wins: WindowClient[], convId: string, seq: string): Promise<string | null | undefined> {
  if (!wins.length) return Promise.resolve(undefined)
  return new Promise(resolve => {
    const ch = new MessageChannel()
    const timer = setTimeout(() => resolve(undefined), 6000)
    ch.port1.onmessage = e => { clearTimeout(timer); resolve((e.data as { text?: string | null }).text) }
    wins[0].postMessage({ type: 'decrypt', convId, seq }, [ch.port2])
  })
}

/** "Sender" or "Sender · #channel", from what the page cached (the push itself has no names for E2EE). */
async function titleFor(s: SwSession, p: Payload): Promise<string> {
  const db = await LocalDb.open(BigInt(s.userId))
  try {
    const conv = (await db.loadConvs()).find(c => String(c.id) === p.conversationId)
    const members = conv ? await db.loadMembers(String(conv.workspaceId)) : null
    const m = members?.members.find(x => String(x.user?.id) === p.senderId)
    const sender = m?.profile?.displayName || m?.user?.displayName || m?.user?.handle || 'orbits'
    return conv?.name ? `${sender} · #${conv.name}` : sender
  } finally {
    db.close()
  }
}

sw.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.notification.close()
  const p = event.notification.data || {}
  event.waitUntil((async () => {
    const wins = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true })
    // Admin and onboarding pages share the origin but cannot route chat notifications.
    const app = wins.find(w => new URL(w.url).pathname === '/')
    const query = new URLSearchParams()
    if (p.conversationId) {
      query.set('c', p.conversationId)
      if (p.seq) query.set('seq', p.seq)
      if (p.threadRootSeq) query.set('thread', p.threadRootSeq)
    }
    if (app) {
      try {
        await app.focus()
        if (!p.conversationId) return
        const channel = new MessageChannel()
        const received = new Promise<boolean>(resolve => {
          const timeout = setTimeout(() => resolve(false), 1500)
          channel.port1.onmessage = () => { clearTimeout(timeout); resolve(true) }
        })
        app.postMessage({ type: 'open', convId: p.conversationId, seq: p.seq, thread: p.threadRootSeq }, [channel.port2])
        if (await received) return
      } catch { /* The client closed or could not be focused. */ }
    }
    return sw.clients.openWindow(query.size ? `/?${query}` : '/')
  })())
})

// The browser rotated the subscription. Subscribe again with the same key; the app sends the new endpoint to the
// server on its next start (it re-registers every start, GUIDE 5).
// shortcut: the server learns the new endpoint only when the app next opens; the session in 'orbits-sw' could
// register it from here if pushes must survive rotation while the app stays closed.
sw.addEventListener('pushsubscriptionchange', (event: ExtendableEvent & { oldSubscription?: PushSubscription }) => {
  const opts = event.oldSubscription?.options
  if (opts) event.waitUntil(sw.registration.pushManager.subscribe(opts).catch(() => {}))
})
