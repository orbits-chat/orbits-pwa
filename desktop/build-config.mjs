import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const OFFICIAL_SERVER = 'https://orbits-app.startupme.me'
export const PUBLIC_FLAVORS = ['prod', 'stg']
export const EDITIONS = ['official', 'self-hosted']
export const TARGETS = ['linux', 'linux-appimage', 'linux-deb', 'mac', 'mac-signed', 'win', 'win-signed']
const flavors = JSON.parse(readFileSync(new URL('./flavors.json', import.meta.url), 'utf8'))
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

export function artifactStem(flavor, edition) {
  if (!Object.hasOwn(flavors, flavor)) throw new Error(`Unknown flavor: ${flavor}`)
  if (!EDITIONS.includes(edition)) throw new Error(`Unknown edition: ${edition}`)
  return `${flavors[flavor].executable}-${edition}`
}

// Pure configuration, shared by the packager and tests; no Electron installation needed.
export function createBuildConfig({ target = 'linux', flavor = 'prod', edition = 'self-hosted', fixedServer = '' } = {}) {
  if (!TARGETS.includes(target)) throw new Error(`Unknown target: ${target}`)
  const stem = artifactStem(flavor, edition)
  const f = flavors[flavor]
  if (edition === 'official' && fixedServer.trim() && fixedServer.trim() !== OFFICIAL_SERVER) {
    throw new Error('Official builds must use the official server')
  }
  const fixed = edition === 'official' ? OFFICIAL_SERVER : fixedServer.trim()
  const url = fixed ? URL.parse(fixed) : null
  if (fixed && (!url || url.username || url.password || url.href !== `${url.origin}/` ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))) {
    throw new Error('ORBITS_FIXED_SERVER_URL must be an HTTPS origin (HTTP is allowed on loopback for testing)')
  }
  const customId = edition === 'self-hosted' && url ? createHash('sha256').update(url.origin).digest('hex').slice(0, 12) : ''
  const suffix = edition === 'official' ? '.official' : customId ? `.fixed.${customId}` : ''
  const displayName = f.productName.replace(/^orbits\b/, 'Orbits')
  // Keep the original profile directory when changing the visible app/bundle name.
  const profileName = edition === 'official' ? `${f.productName} Official` : customId ? `${f.productName} Fixed ${customId}` : f.productName
  const productName = edition === 'official' ? displayName : customId ? profileName : `${displayName} Self-hosted`
  const executable = edition === 'official' ? `${f.executable}-official` : customId ? `${f.executable}-fixed-${customId}` : f.executable
  const artifactName = `${customId ? `${executable}-custom` : stem}-\${version}-\${arch}.\${ext}`
  const sandboxedAppImage = target === 'linux-appimage'
  const base = pkg.build
  return {
    ...base,
    appId: base.appId + f.appIdSuffix + suffix,
    productName,
    extraMetadata: {
      // Unique package names as well as app IDs: Debian packages must also coexist.
      name: executable, productName, profileName, desktopName: `${executable}.desktop`, flavor,
      edition: customId ? 'custom' : edition, defaultServer: f.server,
      fixedServer: url?.origin ?? '', requireSandbox: sandboxedAppImage,
    },
    linux: {
      ...base.linux, icon: `icons/${flavor}/icon-1024.png`, artifactName, executableName: executable,
      ...(target === 'linux-deb' ? { target: 'deb' } : {}),
    },
    ...(sandboxedAppImage ? { appImage: { executableArgs: [] } } : {}),
    win: { ...base.win, icon: `icons/${flavor}/icon-1024.png`, artifactName, forceCodeSigning: target === 'win-signed' },
    mac: {
      ...base.mac, icon: `icons/${flavor}/icon-mac-1024.png`, artifactName,
      // Internal builds are ad-hoc signed; release builds require Developer ID and notarization.
      ...(target === 'mac' ? { identity: '-', hardenedRuntime: false } : { notarize: true, forceCodeSigning: true }),
    },
  }
}
