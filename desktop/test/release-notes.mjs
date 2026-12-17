import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createBuildConfig } from '../build-config.mjs'
import { expectedAssets, renderReleaseNotes } from '../release-notes.mjs'

const version = '0.1.2'
const context = { version, repository: 'orbits-chat/orbits-pwa', sha: '0123456789abcdef', runId: '123' }

for (const platform of ['linux', 'macos', 'windows']) {
  test(`${platform}: all four variants have real download links and no absent platforms`, () => {
    const assets = expectedAssets(platform, version)
    assert.equal(assets.length, platform === 'windows' ? 4 : 8)
    assert.equal(new Set(assets).size, assets.length)
    const tag = `desktop-v${version}-${platform}`
    const notes = renderReleaseNotes({ ...context, tag, assets, platforms: [platform] })
    const linked = [...notes.matchAll(/releases\/download\/[^/]+\/([^)]*)/g)].map(match => decodeURIComponent(match[1]))
    assert.deepEqual(linked.sort(), [...assets, 'SHA256SUMS'].sort())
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
  assert.equal([...notes.matchAll(/\[⬇ /g)].length, 21)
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
    assert.match(readFileSync(output, 'utf8'), /## 📦 다운로드/)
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
