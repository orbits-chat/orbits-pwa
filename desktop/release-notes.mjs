import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { artifactStem, EDITIONS, OFFICIAL_SERVER, PUBLIC_FLAVORS } from './build-config.mjs'
import { RELEASE_LOCALES } from './release-locales.mjs'

const FORMATS = {
  linux: [['DEB', 'amd64.deb'], ['AppImage', 'x86_64.AppImage']],
  macos: [['DMG', 'universal.dmg'], ['ZIP', 'universal.zip']],
  windows: [['Installer', 'x64.exe']],
}
const navigation = RELEASE_LOCALES.map(locale => `[${locale.name}](#${locale.anchor})`).join(' · ')

export function expectedAssets(platform, version) {
  if (!Object.hasOwn(FORMATS, platform)) throw new Error(`Unknown platform: ${platform}`)
  return PUBLIC_FLAVORS.flatMap(flavor => EDITIONS.flatMap(edition =>
    FORMATS[platform].map(([, suffix]) => `${artifactStem(flavor, edition)}-${version}-${suffix}`)))
}

function renderLocale(t, { platforms, version, tag, base, download, sha, runId }) {
  const lines = [
    `<a name="${t.anchor}"></a>`, '', `## ${t.name}`, '', `> ${t.intro}`, '', `### ${t.choose}`, '',
    `| ${t.connection} | 🟢 PROD | 🟠 STG |`, '| :--- | :--- | :--- |',
    `| **${t.official}** | ${t.prodOfficial} | ${t.stgOfficial} |`,
    `| **${t.selfHosted}** | ${t.prodSelf} | ${t.stgSelf} |`, '',
    `**${t.server}:** [${OFFICIAL_SERVER}](${OFFICIAL_SERVER}) · ${t.fixedServer}`, '',
    '> [!IMPORTANT]', `> ${t.sharedServer}`, '', t.coexist, '',
    `### ${t.downloads}`, '', t.downloadHelp, '',
  ]
  for (const platform of platforms) {
    const formats = FORMATS[platform]
    const label = name => name === 'Installer' ? t.installer : name
    lines.push(`#### ${t[platform]}`, '', `| ${t.app} | ${t.channel} | ${formats.map(([name]) => label(name)).join(' | ')} |`,
      `| :--- | :---: | ${formats.map(() => ':---:').join(' | ')} |`)
    for (const flavor of PUBLIC_FLAVORS) {
      for (const edition of EDITIONS) {
        const app = edition === 'official' ? t.official : t.selfHosted
        const channel = flavor === 'prod' ? '🟢 **PROD**' : '🟠 **STG**'
        const links = formats.map(([name, suffix]) => `[⬇ ${label(name)}](${download(`${artifactStem(flavor, edition)}-${version}-${suffix}`)})`)
        lines.push(`| ${app} | ${channel} | ${links.join(' | ')} |`)
      }
    }
    lines.push('')
  }
  lines.push(`### ${t.install}`, '')
  if (platforms.includes('linux')) {
    lines.push('<details>', `<summary>${t.linuxInstall}</summary>`, '', t.debHelp, '',
      '```bash', `sudo apt install ./orbits-official-${version}-amd64.deb`, '```', '', t.appImageHelp, '',
      '```bash', `chmod +x orbits-official-${version}-x86_64.AppImage`, `./orbits-official-${version}-x86_64.AppImage`, '```', '',
      t.fuse, '', `> ${t.sandbox}`, '', t.unsigned, '', '</details>', '')
  }
  if (platforms.includes('macos')) {
    lines.push('<details>', `<summary>${t.macInstall}</summary>`, '', t.macHelp, '', t.macSigned, '', '</details>', '')
  }
  if (platforms.includes('windows')) {
    lines.push('<details>', `<summary>${t.winInstall}</summary>`, '', t.winHelp, '', '</details>', '')
  }
  lines.push(`### ${t.integrity}`, '', `[⬇ ${t.checksums}](${download('SHA256SUMS')})`, '', t.verify, '',
    '```bash', 'sha256sum --ignore-missing -c SHA256SUMS', '```', '', t.hashWarning, '',
    `### ${t.buildInfo}`, '', `- **${t.version}:** \`${version}\` · **${t.tag}:** \`${tag}\``,
    `- **${t.publicChannels}:** PROD / STG · **${t.platforms}:** ${platforms.join(' / ')}`,
    ...(sha ? [`- **${t.source}:** [\`${sha.slice(0, 7)}\`](${base}/commit/${sha})`] : []),
    ...(runId ? [`- **${t.build}:** [GitHub Actions #${runId}](${base}/actions/runs/${runId})`] : []),
    '', `> 💡 ${t.permalink}`, '', navigation, '')
  return lines.join('\n')
}

export function renderReleaseNotes({ assets, platforms, version, tag, repository, sha = '', runId = '' }) {
  if (!platforms.length) throw new Error('No release platforms selected')
  const expected = platforms.flatMap(platform => expectedAssets(platform, version))
  const missing = expected.filter(file => !assets.includes(file))
  const unexpected = assets.filter(file => !expected.includes(file))
  if (missing.length || unexpected.length) {
    throw new Error(`Release asset mismatch. Missing: ${missing.join(', ')}; unexpected: ${unexpected.join(', ')}`)
  }
  const base = `https://github.com/${repository}`
  const download = file => `${base}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(file)}`
  const badge = (text, color) => `![${text}](https://img.shields.io/badge/${encodeURIComponent(text).replaceAll('-', '--')}-${color}?style=for-the-badge)`
  const header = [
    `<p align="center"><img src="https://raw.githubusercontent.com/${repository}/${sha || tag}/branding/prod/source.png" width="96" alt="orbits"></p>`,
    '', '# 🌌 orbits Desktop', '',
    `${badge(`v${version}`, '6554C0')} ${badge('PROD', '16A34A')} ${badge('STG', 'F59E0B')} ${badge('Official + Self hosted', '2563EB')}`,
    '', `🌐 ${navigation}`, '',
  ].join('\n')
  return header + '\n' + RELEASE_LOCALES.map(locale => renderLocale(locale, { platforms, version, tag, base, download, sha, runId })).join('\n---\n\n')
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [directory, output, tag] = process.argv.slice(2)
  if (!directory || !output || !tag) throw new Error('Usage: node desktop/release-notes.mjs <asset-directory> <output.md> <tag>')
  const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  const assets = readdirSync(directory).filter(file => /\.(deb|AppImage|dmg|zip|exe)$/.test(file))
  const platform = process.env.GITHUB_REF_TYPE === 'tag' && /-(linux|macos)$/.exec(tag)?.[1]
  const platforms = platform ? [platform] : Object.keys(FORMATS)
  writeFileSync(output, renderReleaseNotes({
    assets, platforms, version, tag, repository: process.env.GITHUB_REPOSITORY,
    sha: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID,
  }))
}
