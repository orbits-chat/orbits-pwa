import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createBuildConfig } from '../build-config.mjs'
import { expectedAssets, renderReleaseNotes } from '../release-notes.mjs'
import { RELEASE_LOCALES } from '../release-locales.mjs'

const version = '0.1.2'
const context = { version, repository: 'orbits-chat/orbits-pwa', sha: '0123456789abcdef', runId: '123' }

for (const platform of ['linux', 'macos', 'windows']) {
  test(`${platform}: all four variants have real download links and no absent platforms`, () => {
    const assets = expectedAssets(platform, version)
    assert.equal(assets.length, platform === 'windows' ? 4 : 8)
    assert.equal(new Set(assets).size, assets.length)
    const tag = `desktop-v${version}-${platform}`
    const notes = renderReleaseNotes({ ...context, tag, assets, platforms: [platform] })
    for (const locale of RELEASE_LOCALES) {
      const section = notes.split(`## ${locale.name}\n`)[1].split('\n## ')[0]
      const linked = [...section.matchAll(/releases\/download\/[^/]+\/([^)]*)/g)].map(match => decodeURIComponent(match[1]))
      assert.deepEqual(linked.sort(), [...assets, 'SHA256SUMS'].sort(), locale.id)
      assert.ok(section.includes(locale.sharedServer), `${locale.id}: shared-server warning`)
      assert.ok(section.includes(locale.hashWarning), `${locale.id}: checksum disclaimer`)
      assert.ok(section.includes(locale.coexist), `${locale.id}: server selection and DEV policy`)
      assert.ok(section.includes(locale[platform]), `${locale.id}: platform title`)
      if (platform === 'linux') assert.ok(section.includes(locale.sandbox), `${locale.id}: sandbox warning`)
      if (platform === 'macos') assert.ok(section.includes(locale.macSigned), `${locale.id}: signing policy`)
      if (platform === 'windows') assert.ok(section.includes(locale.winHelp), `${locale.id}: signing policy`)
    }
    assert.match(notes, /PROD와 STG는 같은 서버/)
    assert.match(notes, /https:\/\/orbits-app\.startupme\.me/)
    assert.match(notes, /DEV 빌드는 공개하지 않습니다/)
    assert.doesNotMatch(notes, /orbits-dev-/)
    assert.ok(notes.includes(`/actions/runs/${context.runId}`))
    assert.ok(notes.includes(`/commit/${context.sha}`))
    if (platform !== 'macos') assert.doesNotMatch(notes, /공증·staple 검증을 통과/)
  })
}

test('full release contains all 20 installers and SHA256SUMS', () => {
  const platforms = ['linux', 'macos', 'windows']
  const assets = platforms.flatMap(platform => expectedAssets(platform, version))
  assert.equal(assets.length, 20)
  const notes = renderReleaseNotes({ ...context, tag: `desktop-v${version}`, platforms, assets })
  assert.equal([...notes.matchAll(/\[⬇ /g)].length, 21 * RELEASE_LOCALES.length)
  assert.ok(Buffer.byteLength(notes, 'utf8') < 125000, 'all languages fit in one release body')
})

test('all four locales are complete, with stable language anchors and no fallback strings', () => {
  assert.deepEqual(RELEASE_LOCALES.map(locale => locale.id), ['ko', 'ja', 'en', 'de'])
  const platforms = ['linux', 'macos', 'windows']
  const notes = renderReleaseNotes({ ...context, tag: `desktop-v${version}`, platforms, assets: platforms.flatMap(p => expectedAssets(p, version)) })
  const keys = Object.keys(RELEASE_LOCALES[0]).sort()
  for (const locale of RELEASE_LOCALES) {
    assert.deepEqual(Object.keys(locale).sort(), keys, locale.id)
    for (const [key, value] of Object.entries(locale)) assert.ok(typeof value === 'string' && value.length, `${locale.id}.${key}`)
    assert.equal(notes.split(`\n## ${locale.name}\n`).length - 1, 1, `${locale.id}: unique heading`)
    assert.ok(notes.includes(`[${locale.name}](#${locale.anchor})`))
    assert.equal(notes.split(`<a name="${locale.anchor}"></a>`).length - 1, 1, `${locale.id}: explicit anchor`)
  }
  assert.match(notes, /PRODとSTGは同じサーバー/)
  assert.match(notes, /PROD and STG connect to the same server/)
  assert.match(notes, /PROD- und STG-Apps verbinden sich mit demselben Server/)
  assert.doesNotMatch(notes, /undefined|\[object Object\]/)
})

test('release filenames agree with build artifact templates and platform-specific architecture names', () => {
  for (const [platform, formats] of Object.entries({ linux: [['amd64','deb'],['x86_64','AppImage']], macos: [['universal','dmg'],['universal','zip']], windows: [['x64','exe']] })) {
    const assets = expectedAssets(platform, version)
    for (const flavor of ['prod','stg']) {
      for (const edition of ['official','self-hosted']) {
        const config = createBuildConfig({ flavor, edition })
        const template = (platform === 'linux' ? config.linux : platform === 'macos' ? config.mac : config.win).artifactName
        for (const [arch, ext] of formats) {
          assert.ok(assets.includes(template.replace('${version}',version).replace('${arch}',arch).replace('${ext}',ext)))
        }
      }
    }
  }
})

test('missing variants, dev/unknown files and wrong platform files block publication', () => {
  const assets = expectedAssets('linux', version)
  const render = files => renderReleaseNotes({ ...context, tag: `desktop-v${version}-linux`, platforms: ['linux'], assets: files })
  assert.throws(() => render(assets.slice(1)), /Missing: orbits-official/)
  assert.throws(() => render([...assets, 'orbits-dev-official-0.1.2-amd64.deb']), /unexpected: orbits-dev/)
  assert.throws(() => render([...assets, expectedAssets('macos', version)[0]]), /unexpected:/)
  assert.throws(() => render([]), /Missing:/)
  assert.throws(() => renderReleaseNotes({ ...context, platforms: [], assets: [] }), /No release platforms/)
})

test('release CLI writes the page only for a complete set of installers', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbits-release-cli-'))
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const assets = expectedAssets('linux', pkg.version)
    assets.forEach(file => writeFileSync(join(directory, file), 'test installer'))
    const output = join(directory, 'notes.md')
    const args = [fileURLToPath(new URL('../release-notes.mjs', import.meta.url)), directory, output, `desktop-v${pkg.version}-linux`]
    const options = { encoding: 'utf8', env: { ...process.env, GITHUB_REF_TYPE: 'tag', GITHUB_REPOSITORY: context.repository } }
    assert.equal(spawnSync(process.execPath, args, options).status, 0)
    assert.match(readFileSync(output, 'utf8'), /### 📦 다운로드/)
    unlinkSync(join(directory, assets[0]))
    assert.notEqual(spawnSync(process.execPath, args, options).status, 0)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('preview release links use the preview tag, not the default branch', () => {
  const platforms = ['linux','macos','windows']
  const notes = renderReleaseNotes({ ...context, tag: 'preview-123', platforms, assets: platforms.flatMap(p => expectedAssets(p, version)) })
  assert.match(notes, /releases\/download\/preview-123\//)
  assert.doesNotMatch(notes, /releases\/download\/main\//)
})
