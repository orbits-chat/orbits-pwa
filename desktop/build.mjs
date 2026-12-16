// Builds one flavor of the desktop app: node build.mjs <linux|linux-appimage|linux-deb|mac|mac-signed|win|win-signed> [prod|stg|dev]
// Each flavor is its own app (app id, name, executable, icon, profile), so prod, stg and dev install side by side.
// "server" in flavors.json, when set, is filled in on the first-run screen.
import { build, Platform } from 'electron-builder'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const [target = 'linux', flavor = 'prod'] = process.argv.slice(2)
const flavors = JSON.parse(readFileSync(new URL('./flavors.json', import.meta.url), 'utf8'))
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const f = flavors[flavor]
if (!f) throw new Error(`flavor must be one of ${Object.keys(flavors).join(', ')}`)
const platforms = { linux: Platform.LINUX, 'linux-appimage': Platform.LINUX, 'linux-deb': Platform.LINUX,
  mac: Platform.MAC, 'mac-signed': Platform.MAC, win: Platform.WINDOWS, 'win-signed': Platform.WINDOWS }
if (!Object.hasOwn(platforms, target)) throw new Error(`target must be one of ${Object.keys(platforms).join(', ')}`)
const officialAppImage = target === 'linux-appimage'

const base = pkg.build
const icon = `icons/${flavor}/icon-1024.png`
const fixed = process.env.ORBITS_FIXED_SERVER_URL?.trim()
const url = fixed ? URL.parse(fixed) : null
if (fixed && (!url || url.username || url.password || url.href !== `${url.origin}/` ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))) {
  throw new Error('ORBITS_FIXED_SERVER_URL must be an HTTPS origin (HTTP is allowed on loopback for testing)')
}
const fixedId = url ? createHash('sha256').update(url.origin).digest('hex').slice(0, 12) : ''
const productName = fixedId ? `${f.productName} Fixed ${fixedId}` : f.productName
const executable = fixedId ? `${f.executable}-fixed-${fixedId}` : f.executable
const artifactName = `${executable}-\${version}-\${arch}.\${ext}`
const config = {
  ...base,
  appId: base.appId + f.appIdSuffix + (fixedId ? `.fixed.${fixedId}` : ''),
  productName,
  // read by main.js from the packaged package.json
  extraMetadata: {
    productName, desktopName: `${executable}.desktop`, flavor, defaultServer: f.server,
    fixedServer: url?.origin ?? '', requireSandbox: officialAppImage,
  },
  linux: { ...base.linux, icon, artifactName, executableName: executable, ...(target === 'linux-deb' ? { target: 'deb' } : {}) },
  ...(officialAppImage ? { appImage: { executableArgs: [] } } : {}),
  win: { ...base.win, icon, artifactName, forceCodeSigning: target === 'win-signed' },
  mac: {
    ...base.mac, icon: `icons/${flavor}/icon-mac-1024.png`, artifactName, // rounded, as macOS app icons are
    // internal builds: ad-hoc signature (Apple Silicon runs nothing unsigned; electron-builder does not fall back to
    // it), which needs the hardened runtime off. Distribution: Developer ID from the keychain or CSC_LINK, notarized.
    ...(target === 'mac' ? { identity: '-', hardenedRuntime: false } : { notarize: true, forceCodeSigning: true }),
  },
}

await build({ targets: platforms[target].createTarget(), config, publish: 'never' })
