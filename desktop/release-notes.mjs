import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { artifactStem, EDITIONS, OFFICIAL_SERVER, PUBLIC_FLAVORS } from './build-config.mjs'

const FORMATS = {
  linux: { title: '🐧 Linux · Intel / AMD 64-bit', files: [['DEB', 'amd64.deb'], ['AppImage', 'x86_64.AppImage']] },
  macos: { title: '🍎 macOS · Universal (Apple Silicon + Intel)', files: [['DMG', 'universal.dmg'], ['ZIP', 'universal.zip']] },
  windows: { title: '🪟 Windows · Intel / AMD 64-bit', files: [['Installer', 'x64.exe']] },
}

export function expectedAssets(platform, version) {
  if (!Object.hasOwn(FORMATS, platform)) throw new Error(`Unknown platform: ${platform}`)
  return PUBLIC_FLAVORS.flatMap(flavor => EDITIONS.flatMap(edition =>
    FORMATS[platform].files.map(([, suffix]) => `${artifactStem(flavor, edition)}-${version}-${suffix}`)))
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
  const lines = [
    `<p align="center"><img src="https://raw.githubusercontent.com/${repository}/${sha || tag}/branding/prod/source.png" width="96" alt="orbits"></p>`,
    '',
    '# 🌌 orbits Desktop',
    '',
    '> **당신의 대화를 위한 작은 궤도.** 공식 서버에서 바로 시작하거나, 나만의 서버에 연결하세요.',
    '',
    `${badge(`v${version}`, '6554C0')} ${badge('PROD', '16A34A')} ${badge('STG', 'F59E0B')} ${badge('Official + Self hosted', '2563EB')}`,
    '',
    '## 🧭 어떤 앱을 받을까요?',
    '',
    '| 연결 방식 | 🟢 PROD | 🟠 STG |',
    '| :--- | :--- | :--- |',
    '| **☁️ 공식 서버용** | 일반 사용 권장 | STG 앱 채널 확인용 |',
    '| **🏠 Self-hosted용** | 내 서버 주소를 입력해 연결 | 내 서버에서 STG 앱 채널 확인 |',
    '',
    `**공식 서버:** [${OFFICIAL_SERVER}](${OFFICIAL_SERVER}) · 서버 주소 고정, 서버 선택 화면 없음`,
    '',
    '> [!IMPORTANT]',
    '> 공식 서버용 **PROD와 STG는 같은 서버에 연결**합니다. STG는 별도 테스트 서버나 데이터 격리를 의미하지 않습니다. 현재 두 채널은 같은 소스로 빌드되며 이름·아이콘·앱 식별자·프로필을 구분합니다.',
    '',
    '네 종류는 함께 설치할 수 있습니다. Self-hosted용은 첫 실행에 서버 주소를 입력하고 이후 변경할 수 있습니다. DEV 빌드는 공개하지 않습니다.',
    '',
    '---',
    '',
    '## 📦 다운로드',
    '',
    '원하는 **연결 방식 × 채널**을 고르세요. 아래 링크는 이 릴리스의 파일을 직접 내려받습니다.',
    '',
  ]
  for (const platform of platforms) {
    const format = FORMATS[platform]
    lines.push(`### ${format.title}`, '', `| 앱 | 채널 | ${format.files.map(([name]) => name).join(' | ')} |`,
      `| :--- | :---: | ${format.files.map(() => ':---:').join(' | ')} |`)
    for (const flavor of PUBLIC_FLAVORS) {
      for (const edition of EDITIONS) {
        const label = edition === 'official' ? '☁️ 공식 서버용' : '🏠 Self-hosted용'
        const channel = flavor === 'prod' ? '🟢 **PROD**' : '🟠 **STG**'
        const links = format.files.map(([name, suffix]) => `[⬇ ${name}](${download(`${artifactStem(flavor, edition)}-${version}-${suffix}`)})`)
        lines.push(`| ${label} | ${channel} | ${links.join(' | ')} |`)
      }
    }
    lines.push('')
  }
  lines.push('---', '', '## 🛠️ 설치 가이드', '')
  if (platforms.includes('linux')) {
    lines.push('<details>', '<summary>🐧 Linux — DEB / AppImage 설치</summary>', '',
      '**Debian / Ubuntu:** 받은 DEB 파일이 있는 폴더에서 실행하세요. 아래는 공식 서버용 PROD 예시입니다.', '',
      '```bash', `sudo apt install ./orbits-official-${version}-amd64.deb`, '```', '',
      '**AppImage:** 실행 권한을 준 뒤 실행하세요.', '',
      '```bash', `chmod +x orbits-official-${version}-x86_64.AppImage`, `./orbits-official-${version}-x86_64.AppImage`, '```', '',
      'AppImage는 FUSE가 필요합니다. FUSE를 사용할 수 없다면 `APPIMAGE_EXTRACT_AND_RUN=1 ./파일명.AppImage`로 실행할 수 있습니다.', '',
      '> Chromium 샌드박스를 끄는 `--no-sandbox`는 지원하지 않습니다. 사용자 네임스페이스가 제한된 환경에서는 샌드박스 헬퍼가 포함된 **DEB를 사용하세요.**', '',
      'Linux 파일은 별도 코드 서명 없이 배포합니다. 아래 SHA-256으로 다운로드 무결성을 확인하세요.', '', '</details>', '')
  }
  if (platforms.includes('macos')) {
    lines.push('<details>', '<summary>🍎 macOS — DMG / ZIP 설치</summary>', '',
      'DMG를 열어 앱을 **응용 프로그램** 폴더로 옮기거나 ZIP을 풀어 설치하세요.', '',
      'Apple Silicon과 Intel에서 동작하는 Universal 앱입니다. Developer ID 서명·Apple 공증·staple 검증을 통과한 빌드만 게시합니다.', '', '</details>', '')
  }
  if (platforms.includes('windows')) {
    lines.push('<details>', '<summary>🪟 Windows — 설치 프로그램 실행</summary>', '',
      '원하는 채널의 EXE를 실행해 설치하세요. 코드 서명 검증을 통과한 설치 프로그램만 게시합니다.', '', '</details>', '')
  }
  lines.push('## 🔐 파일 무결성', '', `[⬇ SHA256SUMS 다운로드](${download('SHA256SUMS')})`, '',
    'Linux에서는 설치 파일과 SHA256SUMS를 같은 폴더에 두고 확인할 수 있습니다.', '',
    '```bash', 'sha256sum --ignore-missing -c SHA256SUMS', '```', '',
    '체크섬은 파일 손상 여부를 확인하기 위한 값이며, 코드 서명을 대신하지 않습니다.', '',
    '---', '', '### 🔎 빌드 정보', '',
    `- **버전:** \`${version}\` · **태그:** \`${tag}\``,
    `- **공개 채널:** PROD / STG · **플랫폼:** ${platforms.join(' / ')}`,
    ...(sha ? [`- **소스:** [\`${sha.slice(0, 7)}\`](${base}/commit/${sha})`] : []),
    ...(runId ? [`- **빌드 기록:** [GitHub Actions #${runId}](${base}/actions/runs/${runId})`] : []),
    '', '> 💡 다운로드 링크는 이 태그에 고정됩니다. 릴리스와 파일이 유지되는 동안 같은 URL을 사용할 수 있습니다.', '')
  return lines.join('\n')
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
