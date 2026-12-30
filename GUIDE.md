# orbits PWA: development guide

The web client, and the desktop client as an installed PWA. Read the platform-neutral
**[client guide](../orbits/docs/client-guide.md)** first
([on GitHub](https://github.com/orbits-chat/orbits/blob/main/docs/client-guide.md)). This file only
covers what is specific to the browser. Section numbers like "CG 6" refer to the client guide.

For product branding and distribution, see the [custom build guide](docs/custom-build.md): app names,
in-page logos, generated icons, PWA installation IDs, desktop app IDs and profile compatibility.

## 1. Stack

| Concern | Choice | Why |
|---|---|---|
| Language | TypeScript (strict) | |
| Build | Vite | dev proxy (section 2), fast HMR, plain ES output |
| UI | your choice (React, Svelte, Solid) | nothing in the protocol depends on it |
| Protobuf | `@bufbuild/protobuf` v2 + `protoc-gen-es` via `buf generate` | `int64` as `bigint`, binary and JSON codecs, small bundles |
| Local store | IndexedDB (e.g. `idb` or Dexie) | events, conversations, outbox, keys; survives restarts, works in the service worker |
| Service worker | Workbox or hand-written | offline shell, Web Push |
| E2EE | `ts-mls` (used in `examples/e2ee`), or OpenMLS compiled to WASM | CG 13 |

Code generation (`buf.gen.yaml`):

```yaml
version: v2
inputs:
  - directory: ../orbits/proto   # or a git submodule / copied tag
plugins:
  - local: protoc-gen-es
    out: src/gen
    opt: target=ts
```

Use **binary** frames on the WebSocket (`ws.binaryType = 'arraybuffer'`, `fromBinary(ServerFrameSchema, ...)`).
`int64` fields are `bigint`. Use them as map keys via `String(id)`, and never convert to `number`.

## 2. Origin: serve the PWA next to the API

The server sends **no CORS headers**, so the PWA must run on the **same origin** as the API. That is also what lets
the server's OAuth consent page (`/oauth/authorize`) reuse the web session (below). Put a reverse proxy in front:

```
https://chat.example.com/
  /v1/*  /oauth/*  /admin/*  /reset-password  /i18n/*  /health  → orbits server (WebSocket upgrade on /v1/ws)
  everything else                                     → the PWA's static files (index.html fallback)
```

For development, proxy to a local server (`docker compose up -d` in the backend repo, see its README):

```ts
// vite.config.ts
server: { proxy: {
  '/v1': { target: 'http://localhost:8080', ws: true },
  '/oauth': 'http://localhost:8080',
} }
```

**The object store is a different origin.** Uploads `PUT` straight to the presigned S3 URL (CG 9), and downloads
`GET` from it. The bundled SeaweedFS allows cross-origin requests. On AWS S3, R2 and similar, add a bucket CORS
rule allowing `PUT` and `GET` from your app origin, with the headers the ticket lists. For `<img>` and `<video>`, the
short-lived download URL works directly as `src`; fetch with `fetch()` only when you need the bytes (E2EE
decryption).

## 3. Session

- Store the token in `localStorage` under the key **`token`**: the consent page `/oauth/authorize` reads that key, so
  a signed-in user can approve app installs without signing in again. This trades some XSS exposure for that
  convenience, so keep the app free of XSS: a strict CSP (`default-src 'self'`, no inline script, `connect-src 'self'
  <your S3 origin>`), no `innerHTML` with message data, and a sanitising markdown renderer.
- One browser profile = one device. Name it from the user agent ("Chrome on macOS") in `LoginRequest.device_name`.
- Multiple tabs: let one tab own the WebSocket (Web Locks API `navigator.locks.request('orbits-ws', ...)`) and share
  events with the others over a `BroadcastChannel`. Otherwise each tab is a separate connection, and presence,
  typing and notifications get confusing. A simpler first version may just allow multiple sockets; they share the
  device and token.

## 4. Connection and lifecycle

- `new WebSocket(`${location.origin.replace('http', 'ws')}/v1/ws`)`, binary.
- Reconnect on `online` and `visibilitychange` → visible; back off otherwise (CG 4).
- **Presence:** `SetPresence{ONLINE}` while focused and visible, even without input; `AWAY` on `blur`/hidden
  (`document.visibilityState`). Without AWAY the user's phone gets no pushes (CG 11).
- Typing: send on `input` events, throttled to one per 3 s, `STOPPED` on send.
- `MarkRead` only when `document.visibilityState === 'visible'`, the window has focus, and the newest message is in
  view (IntersectionObserver).

## 5. Web Push

```ts
const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' })
const { publicKey } = await api('GET', '/v1/push/vapid-public-key')        // VapidKey, base64url
const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(publicKey) })
const keys = sub.toJSON().keys!                                             // base64url, no padding
await api('PUT', '/v1/devices/current/push', {                             // PushRegistration (protobuf or JSON)
  channel: 'WEB_PUSH', address: sub.endpoint,
  p256dh: b64urlToBytes(keys.p256dh), auth: b64urlToBytes(keys.auth),      // send bytes; in JSON use standard base64
})
```

- Ask for notification permission after a user gesture (a "turn on notifications" button), never on page load.
- Register again on every start (cheap and idempotent) and when `pushsubscriptionchange` fires in the service worker.
- The browser decrypts the payload. In the service worker:

```js
self.addEventListener('push', event => {
  const p = event.data ? event.data.json() : {}   // PushPayload JSON: lowerCamelCase, int64 as strings, defaults omitted
  event.waitUntil(handle(p))
})
async function handle(p) {
  const tag = p.collapseKey || 'orbits'
  if (p.kind === 'RETRACT' || p.kind === 'READ') {
    for (const n of await self.registration.getNotifications({ tag })) {
      if (p.kind === 'READ' || !p.seq || Number(n.data?.seq) <= Number(p.seq)) n.close()
    }
    if ('setAppBadge' in navigator) navigator.setAppBadge(Number(p.badge || 0))
    return
  }
  if (p.silent) return
  await self.registration.showNotification(p.title || 'orbits', {
    body: p.body || (p.e2ee ? 'New encrypted message' : 'New message'),
    tag, renotify: true, data: p,
  })
  if ('setAppBadge' in navigator) navigator.setAppBadge(Number(p.badge || 0))
}
self.addEventListener('notificationclick', event => {
  event.notification.close()
  const p = event.notification.data || {}
  const url = `/w/${p.workspaceId}/c/${p.conversationId}?seq=${p.seq || ''}`
  event.waitUntil(clients.matchAll({ type: 'window' }).then(ws => ws[0] ? ws[0].navigate(url).then(w => w.focus()) : clients.openWindow(url)))
})
```

- `userVisibleOnly: true` means **every push should show something**. Chrome tolerates a few silent ones (`READ`,
  `RETRACT`) but may show its own "site updated in the background" if you skip too many. Closing notifications counts
  as handling them in practice. Test this on Chrome, Firefox and Safari.
- `e2ee: true` payloads carry no text. A first version shows "New encrypted message". Decrypting in the service worker
  needs the MLS state there (IndexedDB is shared with the page, but make sure only one context advances the MLS state
  at a time).
- **Safari on iOS** supports Web Push only for a PWA added to the home screen (iOS 16.4+).

## 6. Desktop

The installed PWA is the desktop client: a `manifest.webmanifest` with `display: standalone`, icons, and
`share_target` for sharing files to orbits; `navigator.setAppBadge` for the dock or taskbar badge. Wrap it in
Tauri or Electron only if you need things a PWA cannot do (global shortcuts, tray), and keep the same code.

## 7. Attachments

- Images: decode locally (`createImageBitmap`) for width and height, draw a thumbnail on an `OffscreenCanvas` (e.g.
  max 720 px, WebP), compute a blurhash (`blurhash` package) and `sha256` (`crypto.subtle.digest`). Upload the
  thumbnail as its own upload, then the original.
- Show upload progress with `XMLHttpRequest.upload.onprogress` (`fetch` has no upload progress).
- Downloads report bytes as they arrive and keep a completion card. The browser hands the file to its download
  manager and can open a safe image or text preview; Electron saves to a user-selected path and offers to open the
  saved file or reveal it in its folder. The in-app download limit is 128 MiB.
- Link cards preview the first HTTP(S) URL in a visible non-E2EE message. The server fetches public metadata and
  returns raster bytes; recipients never load the remote thumbnail directly. E2EE URLs are not sent for previews.
- E2EE: `crypto.subtle.generateKey({name: 'AES-GCM', length: 256}, true, ...)`, a 12-byte nonce, encrypt before the PUT,
  decrypt after fetching, and show the result through `URL.createObjectURL`.

## 8. Offline

- Cache the app shell in the service worker. Render from IndexedDB at once, then connect and `Sync` (CG 6).
- Keep the outbox in IndexedDB so messages typed offline are sent with the same `client_msg_id` later (CG 8).

## 9. E2EE

`ts-mls` works in the browser (see `examples/e2ee/demo.mjs` for the whole flow: KeyPackages, group creation, commit,
Welcome, encrypt and decrypt). Store MLS state and keys in IndexedDB, wrapped with a non-extractable `CryptoKey` so
a copied database alone is useless. Follow CG 13 for the rules every client shares.

The server allows up to 1,000 conversation members. Inline IDs are included through 50 members and peer read receipts through 49.
Neither cutoff limits encryption. For larger encrypted groups, page `ListConversationMembers`, use only a complete roster, and
refresh it after membership changes and reconnects. Both `ListUserDevices` and `ClaimKeyPackages` accept at most
100 users per request. Member count is not a guarantee of simultaneous device capacity: the server also limits
frame size and the number of devices in a Welcome. Test capacity separately before promising a device count.

## 10. Checklist

- [ ] Same-origin deployment documented, with the proxy config in this repo's README
- [ ] CSP without `unsafe-inline`; no `innerHTML` with server data
- [ ] Binary protobuf on the socket; `bigint` ids everywhere
- [ ] One socket per browser (Web Locks + BroadcastChannel) or a deliberate decision not to
- [ ] ONLINE while reading; AWAY on blur and background
- [ ] Web Push with keys, RETRACT/READ handling, badge
- [ ] Outbox with stable `client_msg_id`
- [ ] Works installed (standalone) on desktop Chrome/Edge and iOS Safari
