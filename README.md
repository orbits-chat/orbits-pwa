# orbits PWA

Web and desktop client for orbits. Read [GUIDE.md](GUIDE.md) and the backend's `docs/client-guide.md` first.

**Agent chats** next to Direct messages lists native agents that accept DMs and keeps existing chats with their unread counts. Pick an agent to start or resume a plaintext conversation. You don't need an @mention. Installed apps and legacy bots stay under **Apps**.

- **Workspace agent** is a regular, resumable agent DM when enabled by a server administrator. Ask about your joined public channels or member profiles. The server returns local results with original message and thread links. If external answers are enabled, the composer tells you that the provider receives your question, up to two earlier questions, selected public posts and member profiles. Other DMs, groups, encrypted chats and attachments are not used. Stop suppresses delivery, not a request already sent. **Workspace highlights** keeps the automatic channel and group briefing separate, with its own opt-in for external public channel summaries. No runner is involved.
- **My agent** appears after workspace admin approval. Create one personal agent per workspace, set instructions, run a task in the background or schedule a task in local time. Results arrive in your own plaintext DM via the approved runner and model. Tasks are best effort and use no tools or channel history. Saving changes stops running work. Deleting your agent keeps past messages and your approval; an administrator can revoke the approval.

For custom app names, logos, icons and app IDs, follow the detailed
[custom build guide](docs/custom-build.md) (PWA and desktop, including profile compatibility and release checks).

## Development

```sh
npm install
npm run server:up   # isolated orbits server on :28080 (S3 on :28333), built from ../orbits
npm run dev         # http://localhost:5173, proxies /v1 (WebSocket too) and /oauth to :28080
npm test            # unit tests (event folding, markdown, mention offsets)
npm run e2e         # browser smoke test against the dev stack; RESETS its database
npm run gen         # regenerate src/gen from ../orbits/proto
```

Keep the backend checkout in `../orbits` at `be46801aa6c7a403e5ddeb2f923bd97e92ef1fa4`, the server version CI verifies. `dev/.env.orbits` holds the
new dev stack's secrets (not committed). Create it like the backend's `scripts/setup.sh` does,
with `ORBITS_PUBLIC_URL=http://localhost:5173` and `ORBITS_S3_PUBLIC_ENDPOINT=http://localhost:28333`.
The first account to sign up becomes server admin and can create a workspace.

## Docker image

`Dockerfile` builds the app and serves it with nginx, which also proxies the orbits server on the same origin
(`deploy/default.conf.template`). Settings at run time:

| Variable | Default | Meaning |
|---|---|---|
| `ORBITS_UPSTREAM` | `http://orbits:8080` | The orbits server, as nginx reaches it |
| `ORBITS_S3_ORIGIN` | empty | The object store origin browsers download from (CSP `img-src`/`connect-src`) |

```sh
docker build -t orbits-pwa .
docker run -p 8080:8080 -e ORBITS_UPSTREAM=http://orbits:8080 -e ORBITS_S3_ORIGIN=https://s3.example.com orbits-pwa
COMPOSE_PROFILES=web npm run server:up   # the image next to the dev stack, on http://localhost:28090
COMPOSE_PROFILES=web APP=http://localhost:28090 npm run e2e
```

CI (`.github/workflows/ci.yml`) runs type checks, unit tests, the build and end-to-end tests against the public
`orbits-chat/orbits` server. It publishes `ghcr.io/<owner>/orbits-pwa:edge` from `main`. For a stable web release,
match the root `package.json` version and push a `vX.Y.Z` tag (e.g. `v0.1.1` publishes image `0.1.1`). That tag
publishes the web image only, not signed desktop installers.

The browser, installed PWA and Electron desktop app check `GET /v1/pwa/version` before sign-in and while open.
When the server announces a newer stable version than the loaded web bundle, the app offers a reload; it never
reloads automatically. This updates the web UI, not the native desktop executable. Announce the version
only after the matching web image is live. Servers without the endpoint or without an announcement show no notice.
Settings → Version shows the loaded bundle and the latest announcement, even after dismissing the banner.
Opening the tab or checking again in a production desktop build also checks GitHub's `desktop-latest` version
for this OS, separately from the web bundle. It does not download or install an update.

## Deployment behind your own proxy

The server sends no CORS headers, so the PWA must be served from the API's origin (GUIDE 2):

```nginx
location ~ ^/(v1|oauth|admin|reset-password|i18n|health)(/|$) {
    proxy_pass http://orbits:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;     # WebSocket on /v1/ws
    proxy_set_header Connection $connection_upgrade;
    proxy_set_header Host $host;
}
location / {
    root /srv/orbits-pwa;                        # npm run build -> dist/
    try_files $uri /index.html;
    add_header Content-Security-Policy "frame-ancestors 'none'";  # only works as a header, not in the page's meta CSP
}
location = /sw.js {
    root /srv/orbits-pwa;
    add_header Cache-Control "no-cache";        # so service worker updates are picked up at once
}
```

Attachments load from the object store, a different origin. Build with its origin so the CSP allows it, and give
the bucket a CORS rule allowing `PUT` and `GET` from the app origin (the bundled SeaweedFS already does):

```sh
ORBITS_S3_ORIGIN=https://s3.example.com npm run build
```

## Desktop app

`desktop/` is an Electron shell around the PWA (GUIDE 6). It asks for the server once, then loads the app from it
(same origin as the API, so nothing changes on the server); the web app switches to `src/platform/desktop.ts`
when the shell's bridge is present. It closes to the tray to stay connected, notifies from the WebSocket (Electron
has no push service), sets the launcher badge, and opens links in the system browser.

```sh
cd desktop && npm install && npm run dist   # desktop/dist/orbits-self-hosted-<version>-x86_64.AppImage (dist:stg, dist:dev)
npm start                                   # run it unpacked
npm run e2e:desktop                         # from the repo root, against the dev stack (resets its database)
```

Running the AppImage needs FUSE (`libfuse2`) or `APPIMAGE_EXTRACT_AND_RUN=1`. The official amd64 AppImage
(`npm run dist:appimage`) refuses to run without Chromium's sandbox. Use the amd64 Debian package
(`npm run dist:deb`) on systems that block unprivileged user namespaces; it installs the sandbox helper.

### Build a desktop app for one server

By default the app asks for a server on first run. To ship a custom build for a single deployment:

```sh
cd desktop
npm ci
ORBITS_FIXED_SERVER_URL=https://chat.example.com npm run dist
```

Use the HTTPS origin that serves the PWA and its API, with no path or credentials. HTTP is accepted only on
loopback for testing. The build opens that server directly and has no server switcher. It has a separate app
identity from the general-purpose build. The same variable works with the macOS targets below.

### macOS

Build on a Mac (Node 22): it makes one universal app for Intel and Apple Silicon, as a `.dmg` and a `.zip`.

```sh
cd desktop && npm ci
npm run dist:mac          # internal builds: ad-hoc signed, no Apple account needed (dist:mac:stg, dist:mac:dev)
npm run dist:mac:signed   # distribution: Developer ID signing and notarization (below)
open dist/                # orbits-self-hosted-<version>-universal.dmg
```

An ad-hoc signed app is not notarized, so macOS refuses it on first open: allow it once in System Settings →
Privacy & Security → "Open Anyway", or run `xattr -dr com.apple.quarantine /Applications/orbits.app`.

For distribution outside the App Store: an Apple Developer account, a "Developer ID Application" certificate in
the keychain (or `CSC_LINK` = base64 .p12 and `CSC_KEY_PASSWORD`), and for notarization `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`. Then `npm run dist:mac:signed`.

### Windows and official releases

```sh
cd desktop && npm ci
npm run dist:win          # unsigned x64 NSIS installer for testing
npm run dist:win:signed   # signed x64 NSIS installer
```

The [desktop release workflow](.github/workflows/desktop-release.yml) builds and publishes **two PROD apps per platform**, including previews:

| Edition | Installed name | Filename stem | Server behavior |
|---|---|---|---|
| Official | **Orbits** | `orbits-official` | Fixed to `https://web.orbits-chat.team` |
| Self-hosted | **Orbits Self-hosted** | `orbits-self-hosted` | User chooses and can change the server |

STG and DEV remain available for local builds. The official STG app uses the same server as PROD, not an isolated environment.

The official app name does not include "Official". Self-hosted names stay distinct even on case-insensitive
filesystems. App IDs, package names, executable names and existing profile directories are unchanged;
`profileName` in the packaged metadata keeps login sessions and settings across display-name changes.

Choose a flavor and edition when building locally (Node 22):

```sh
cd desktop
node build.mjs linux-deb prod official
node build.mjs linux-appimage stg self-hosted
node build.mjs mac-signed stg official
# Existing npm commands default to self-hosted; this also selects the official edition:
ORBITS_EDITION=official npm run dist:mac:signed
```

`ORBITS_FIXED_SERVER_URL` is still supported for custom self-hosted builds, with isolated identities and filenames.
Official builds always use the official server; conflicting URL overrides are rejected.

Tags must match `desktop/package.json`:

| Tag | Platforms | Release type |
|---|---|---|
| `desktop-vX.Y.Z` | Linux, macOS, Windows | Stable |
| `desktop-vX.Y.Z-linux` | Linux only | Prerelease |
| `desktop-vX.Y.Z-macos` | macOS only | Prerelease |

For example, `desktop-v0.1.2-linux` produces four installers: two apps × (`.deb` + `.AppImage`). Linux needs
no signing certificates or additional secrets. macOS produces signed, notarized Universal `.dmg` and `.zip`
files; Windows produces signed x64 `.exe` installers. Platform-only tags do not require other platforms' secrets.
The weekly schedule and manual runs on the default branch publish all-platform previews. Desktop tags do not
publish web images.

Each release includes `SHA256SUMS` and a generated download page in **한국어 / 日本語 / English / Deutsch**,
with language jump links and the same edition tables, installation instructions and source/build links in every language. GitHub Release bodies do not auto-select a language; all four sections
are available on one page. Publication fails if any expected variant is missing or an unexpected installer
(including STG or DEV) is present. The generator is [`desktop/release-notes.mjs`](desktop/release-notes.mjs), with copy in
[`desktop/release-locales.mjs`](desktop/release-locales.mjs); test the build/release contract with
`node --test desktop/test/*.mjs`.

Tag-specific URLs remain available while the release and assets are retained. For example:
`https://github.com/orbits-chat/orbits-pwa/releases/download/desktop-v0.1.2-linux/orbits-official-0.1.2-amd64.deb`.
Other Linux filenames use the edition stems above plus `-<version>-amd64.deb` or `-<version>-x86_64.AppImage`;
macOS uses `-<version>-universal.dmg` / `.zip` and Windows `-<version>-x64.exe`.
GitHub Actions artifacts are temporary; use release assets for public download links.

Configure `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`,
and `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` for signed releases of those platforms. Publication waits for every
selected platform and edition to build and pass signing/verification.

## Flavors and icons

Three flavors, each with its own icon: `prod`, `stg` and `dev` (sources in `branding/<flavor>/source.png`, 1024 px;
`npm run icons` remakes every size from them with Python and Pillow).

- **Web:** `ORBITS_FLAVOR=stg npm run build` (or `docker build --build-arg ORBITS_FLAVOR=stg .`) uses that flavor's
  icons and names the installed app "orbits STG". The default is prod.
- **Desktop:** every flavor/edition is its own app (app id, name, executable, icon, profile), so they install side by side:
  `npm run dist:stg`, `npm run dist:mac:dev`, and so on. `desktop/flavors.json` supplies legacy profile names,
  executable stems and icons; `desktop/build-config.mjs` derives display names and pins existing profile directories.
  A flavor's `server` value, when set, prefills the first-run screen for self-hosted apps.

## Layout

| Path | What |
|---|---|
| `src/platform/` | Everything browser-specific (storage, focus, input, badge, push, locks). `desktop.ts` when running in the desktop shell |
| `desktop/` | The Electron shell and its AppImage build |
| `src/api/` | REST (protobuf bodies) and the WebSocket (Auth, req_id map, backoff, close codes) |
| `src/store/` | App state (`client.ts`) and IndexedDB cache with the outbox (`db.ts`) |
| `src/lib/` | Pure logic: event folding, markdown, mention byte offsets |
| `src/ui/` | React components |
