import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { artifactStem, createBuildConfig, EDITIONS, OFFICIAL_SERVER, PUBLIC_FLAVORS } from '../build-config.mjs'

for (const flavor of ['prod', 'stg', 'dev']) {
  test(`${flavor}: official server is fixed; self-hosted server remains selectable`, () => {
    const official = createBuildConfig({ flavor, edition: 'official' })
    const selfHosted = createBuildConfig({ flavor, edition: 'self-hosted' })
    assert.equal(official.extraMetadata.fixedServer, OFFICIAL_SERVER)
    assert.equal(selfHosted.extraMetadata.fixedServer, '')
    assert.equal(official.extraMetadata.edition, 'official')
    assert.equal(selfHosted.extraMetadata.edition, 'self-hosted')
    assert.notEqual(official.appId, selfHosted.appId)
    assert.notEqual(official.productName, selfHosted.productName)
  })
}

test('production and local staging apps have distinct identities, profiles, package names, executables and artifacts', () => {
  const configs = ['prod', 'stg'].flatMap(flavor => EDITIONS.map(edition => createBuildConfig({ flavor, edition })))
  for (const select of [c => c.appId, c => c.productName, c => c.extraMetadata.profileName, c => c.extraMetadata.name,
    c => c.extraMetadata.desktopName, c => c.linux.executableName, c => c.linux.artifactName]) {
    assert.equal(new Set(configs.map(select)).size, 4)
  }
})

test('GitHub Actions only builds the two production editions for release', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/desktop-release.yml', import.meta.url), 'utf8')
  assert.deepEqual(PUBLIC_FLAVORS, ['prod'])
  assert.deepEqual(EDITIONS, ['official', 'self-hosted'])
  assert.match(workflow, /^\s*flavor: \[prod\]$/m)
  assert.doesNotMatch(workflow, /\bstg\b/i)
})

test('artifact names are readable and consistent across platforms', () => {
  for (const flavor of ['prod', 'stg', 'dev']) {
    for (const edition of EDITIONS) {
      const config = createBuildConfig({ flavor, edition })
      const expected = `${artifactStem(flavor, edition)}-\${version}-\${arch}.\${ext}`
      assert.equal(config.linux.artifactName, expected)
      assert.equal(config.mac.artifactName, expected)
      assert.equal(config.win.artifactName, expected)
      assert.equal(config.extraMetadata.name, config.linux.executableName)
    }
  }
})

test('official app names omit Official; self-hosted apps remain visually distinct and retain their profiles', () => {
  for (const [flavor, suffix] of [['prod', ''], ['stg', ' STG'], ['dev', ' DEV']]) {
    const official = createBuildConfig({ flavor, edition: 'official' })
    const selfHosted = createBuildConfig({ flavor, edition: 'self-hosted' })
    assert.equal(official.productName, `Orbits${suffix}`)
    assert.equal(selfHosted.productName, `Orbits${suffix} Self-hosted`)
    assert.equal(official.extraMetadata.productName, official.productName)
    assert.equal(selfHosted.extraMetadata.productName, selfHosted.productName)
    assert.equal(official.extraMetadata.profileName, `orbits${suffix} Official`)
    assert.equal(selfHosted.extraMetadata.profileName, `orbits${suffix}`)
    assert.notEqual(official.productName.toLowerCase(), selfHosted.productName.toLowerCase())
    assert.equal(official.appId, `me.startupme.orbits.desktop${flavor === 'prod' ? '' : `.${flavor}`}.official`)
    assert.equal(selfHosted.appId, `me.startupme.orbits.desktop${flavor === 'prod' ? '' : `.${flavor}`}`)
  }
})

test('custom fixed-server builds retain isolated identities', () => {
  const custom = createBuildConfig({ fixedServer: 'https://chat.example.com' })
  const other = createBuildConfig({ fixedServer: 'https://other.example.com' })
  assert.equal(custom.extraMetadata.fixedServer, 'https://chat.example.com')
  assert.equal(custom.extraMetadata.edition, 'custom')
  assert.equal(custom.extraMetadata.profileName, custom.productName)
  assert.notEqual(custom.appId, other.appId)
  assert.match(custom.linux.artifactName, /-custom-/)
  assert.notEqual(custom.appId, createBuildConfig({ edition: 'official' }).appId)
})

test('unsafe URLs and attempts to override the official server are rejected', () => {
  for (const fixedServer of ['http://example.com', 'https://user:pass@example.com', 'https://example.com/path',
    'https://example.com?query=1', 'https://example.com#hash', 'not a url', 'file:///tmp/app']) {
    assert.throws(() => createBuildConfig({ fixedServer }), /HTTPS origin/)
  }
  assert.throws(() => createBuildConfig({ edition: 'official', fixedServer: 'https://other.example.com' }), /official server/)
  assert.equal(createBuildConfig({ fixedServer: 'http://localhost:8080' }).extraMetadata.fixedServer, 'http://localhost:8080')
})

test('invalid target, flavor and edition fail before packaging', () => {
  assert.throws(() => createBuildConfig({ target: 'other' }), /Unknown target/)
  assert.throws(() => createBuildConfig({ flavor: 'other' }), /Unknown flavor/)
  assert.throws(() => createBuildConfig({ edition: 'other' }), /Unknown edition/)
})

test('release signing and AppImage sandbox requirements remain enforced', () => {
  assert.equal(createBuildConfig({ target: 'mac-signed' }).mac.notarize, true)
  assert.equal(createBuildConfig({ target: 'mac-signed' }).mac.forceCodeSigning, true)
  assert.equal(createBuildConfig({ target: 'mac' }).mac.identity, '-')
  assert.equal(createBuildConfig({ target: 'win-signed' }).win.forceCodeSigning, true)
  assert.equal(createBuildConfig({ target: 'linux-deb' }).linux.target, 'deb')
  const appImage = createBuildConfig({ target: 'linux-appimage' })
  assert.equal(appImage.extraMetadata.requireSandbox, true)
  assert.deepEqual(appImage.appImage.executableArgs, [])
})

test('desktop package and lockfile versions match', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, lock.version)
  assert.equal(pkg.version, lock.packages[''].version)
})
