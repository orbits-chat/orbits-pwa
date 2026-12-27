# 커스텀 빌드 가이드: 앱 이름·로고·아이콘·앱 ID

이 문서는 이 저장소를 포크해서 **Acme Chat**이라는 이름으로 배포하는 예제로 설명합니다.
예제 이름·도메인·ID는 자신의 것으로 바꾸세요. 아래 설정은 설명용이며, 저장소의 실제 브랜드를 변경하지는 않습니다.

> **PWA와 데스크톱은 별개입니다.** PWA의 manifest를 바꿔도 Electron 앱 이름은 바뀌지 않습니다.
> 데스크톱은 웹 앱을 내장하지 않고 연결한 서버의 PWA를 불러옵니다. 데스크톱 아이콘만 바꿔도
> 서버에서 내려오는 로그인 화면·웹 UI의 로고까지 바뀌는 것은 아닙니다.

## 1. 먼저 결정할 것

| 목적 | 권장 변경 범위 |
|---|---|
| 기존 제품의 이름·그림만 변경 | 표시 이름·이미지만 변경. 설치 ID·실행 파일명·프로필 경로 유지 |
| 원본과 함께 설치할 별도 제품 | 표시 이름, PWA ID, 데스크톱 앱 ID·실행 파일명·프로필 이름 모두 분리 |
| 서버를 사용자가 선택 | 데스크톱 `self-hosted` 빌드, 고정 URL 미설정 |
| 회사 서버 하나에 고정 | `self-hosted` 빌드에 `ORBITS_FIXED_SERVER_URL` 지정 |
| 포크에서 자체 공식 서비스를 운영 | 아래 공식 서버 정책까지 의도적으로 변경 |

**앱 ID를 바꾸는 것은 단순한 이름 변경이 아닙니다.** 새 앱으로 인식되거나 기존 설치본의 업데이트
경로가 끊길 수 있습니다. 반대로 이름만 다르고 ID·프로필이 같으면 기존 앱을 덮어쓰거나 데이터를 공유할 수 있습니다.
기존 사용자가 있다면 설정·로그인·암호화 키가 보존되는지 먼저 검증하세요.

### 수정 위치 빠른 지도

| 항목 | 수정할 원본 |
|---|---|
| PWA 빌드 채널별 이름·HTML 제목 | [`vite.config.ts`](../vite.config.ts)의 `FLAVOR_NAMES`, `flavor()` |
| PROD 설치 이름·PWA ID·테마 | [`public/manifest.webmanifest`](../public/manifest.webmanifest) |
| HTML 제목 템플릿·favicon 링크·터치 아이콘 링크 | [`index.html`](../index.html) |
| 웹 로그인 화면의 브랜드·로고 | [`src/ui/Login.tsx`](../src/ui/Login.tsx) |
| 공통 아이콘 원본 | `branding/{prod,stg,dev}/source.png` |
| 아이콘 생성 규칙 | [`scripts/make-icons.py`](../scripts/make-icons.py) |
| 데스크톱 채널별 기본 이름·실행 파일명 | [`desktop/flavors.json`](../desktop/flavors.json) |
| 데스크톱 기본 앱 ID·패키지 정보 | [`desktop/package.json`](../desktop/package.json) |
| 최종 표시 이름·ID·프로필·파일명 조합 | [`desktop/build-config.mjs`](../desktop/build-config.mjs) |
| 데스크톱 첫 실행 화면 | [`desktop/setup.html`](../desktop/setup.html) |
| 데스크톱 트레이 메뉴·프로필 경로 | [`desktop/main.js`](../desktop/main.js) |
| 공개 Release 제목·설치 예시·4개 언어 문구 | [`desktop/release-notes.mjs`](../desktop/release-notes.mjs), [`desktop/release-locales.mjs`](../desktop/release-locales.mjs) |

## 2. 준비

빌드 명령은 특별한 표시가 없으면 **저장소 루트에서 Bash 기준**입니다. Node.js 22의 최신 패치 버전,
Git, 아이콘 생성용 Python 3와 Pillow가 필요합니다. macOS 빌드는 Mac에서, Windows 설치 프로그램은
Windows에서 빌드하는 구성을 권장합니다.

```bash
npm ci
(cd desktop && npm ci)

# Pillow는 시스템 Python 대신 별도 가상환경에 설치하는 것을 권장합니다.
python3 -m venv "$HOME/.venvs/orbits-icons"
source "$HOME/.venvs/orbits-icons/bin/activate"
python -m pip install Pillow
```

Windows PowerShell에서는 `python -m venv "$HOME\.venvs\orbits-icons"`와 해당 환경의
`Scripts\Activate.ps1`을 사용하세요. 아래 `VAR=value 명령` 형태는 PowerShell에서는
`$env:VAR='value'` 설정 후 명령 실행으로 바꿉니다.

인증서·비밀번호·운영 `.env`는 커밋하지 않습니다. 원본의 `LICENSE`와 `NOTICE`도 보존하세요.

## 3. PWA 이름과 설치 ID 변경

### 3.1 빌드 채널별 이름

[`vite.config.ts`](../vite.config.ts)의 이름 맵을 수정합니다.

```ts
const FLAVOR_NAMES: Record<string, string> = {
  prod: 'Acme Chat',
  stg: 'Acme Chat STG',
  dev: 'Acme Chat DEV',
}
```

현재 `flavor()` 플러그인은 `index.html`의 **정확한 문자열 `<title>orbits</title>`을 찾아**
빌드 채널 이름으로 교체합니다. 가장 적은 수정으로 적용하려면 이 제목 템플릿은 그대로 두세요.
템플릿 자체를 바꾸려면 `transformIndexHtml`의 검색 문자열도 함께 바꿔야 합니다.
이 플러그인은 프로덕션 빌드에만 적용되므로 `npm run dev`의 제목과 최종 빌드 제목이 다를 수 있습니다.

### 3.2 PROD manifest

[`public/manifest.webmanifest`](../public/manifest.webmanifest)의 다음 필드를 수정합니다.
아래는 **변경할 필드만 표시한 예제**입니다. 기존 `icons`, `display` 등 나머지 필드는 유지하세요.

```json
{
  "name": "Acme Chat",
  "short_name": "Acme Chat",
  "description": "Acme 팀 메신저",
  "id": "/?app=acme-chat",
  "start_url": "/",
  "scope": "/",
  "background_color": "#0d1117",
  "theme_color": "#0d1117"
}
```

- `name` / `short_name`: 설치 화면·앱 런처의 이름입니다. PROD는 이 파일 값을 그대로 사용합니다.
- `id`: 브라우저가 설치 앱을 구분하는 식별자입니다. 데스크톱 Bundle ID와는 무관합니다.
  **기존 설치 앱의 이름만 변경한다면 기존 `id`를 유지**하세요.
- `start_url` / `scope`: 현재 프로젝트는 루트 경로 배포를 전제로 합니다. ID를 바꾼다고 이 둘을 바꿀 필요는 없습니다.
  서브디렉터리 배포는 정적 자산·라우팅·서비스 워커 경로까지 별도 수정해야 합니다.
- 색상을 변경한다면 [`index.html`](../index.html)의 `theme-color`, 필요하면 [`src/styles.css`](../src/styles.css)도 함께 조정합니다.
- `lang`과 HTML의 `lang`은 UI의 언어 선택 로직과 별개입니다. 설치 메타데이터의 기본 언어가 필요하면 두 곳을 검토합니다.

### 3.3 STG / DEV manifest

현재 Vite 플러그인은 STG / DEV의 manifest `name`, `short_name`, `id`를 빌드 후에 덮어씁니다.
따라서 `public/manifest.webmanifest`만 수정해서는 STG / DEV의 ID가 바뀌지 않습니다.

별도 제품의 채널 ID도 바꾸려면 `vite.config.ts`의 다음 부분을 함께 변경합니다.

```ts
// 기존: manifest.id = `/?flavor=${name}`
manifest.id = `/?app=acme-chat&flavor=${name}`
```

> PWA ID만 달리하면 **데이터가 격리되는 것은 아닙니다.** 같은 origin의 앱들은 저장소와
> 서비스 워커 범위를 공유할 수 있습니다. 이 프로젝트는 기본적으로 `/sw.js`, `/` scope를 사용하고,
> 서비스 워커 활성화 시 자신의 캐시 이름 외의 캐시를 정리합니다. PROD / STG를 격리하려면
> `chat.example.com`, `chat-stg.example.com`처럼 별도 origin으로 배포하는 것이 안전합니다.
> 백엔드 데이터까지 분리하려면 서버·데이터 저장소도 별도로 구성해야 합니다.

## 4. 로고와 아이콘 교체

### 4.1 채널별 원본 준비

다음 **세 파일**을 자신의 PNG로 교체합니다. 이름을 바꾸지 말고 내용을 교체하세요.

```text
branding/prod/source.png
branding/stg/source.png
branding/dev/source.png
```

권장 형식은 **1024 × 1024 정사각형 PNG**입니다.

- STG / DEV는 배경색·테두리·표식으로 PROD와 쉽게 구분되게 만드세요.
- 현재 생성기는 정사각형 타일을 바탕으로 만들어져 있습니다. 일반 앱 아이콘은 불투명 배경을 권장합니다.
- maskable 아이콘은 OS가 잘라 표시할 수 있으므로 핵심 심볼을 중앙 안전 영역에 배치합니다.
- macOS의 둥근 모서리·여백·그림자는 생성기가 추가합니다. 원본에 macOS용 여백을 이중으로 넣지 마세요.

### 4.2 생성 명령과 결과

Pillow가 설치된 가상환경을 활성화한 뒤 루트에서 실행합니다.

```bash
npm run icons
# 동일한 명령: python3 scripts/make-icons.py
```

| 생성 위치 | 용도 |
|---|---|
| `branding/<flavor>/web/` | 192/512px 앱 아이콘, maskable, favicon, Apple touch, 알림 배지 |
| `public/icons/` | PROD 웹 아이콘 복사본 |
| `desktop/icons/<flavor>/icon-1024.png` | 데스크톱 일반 아이콘 원본 |
| `desktop/icons/<flavor>/icon-mac-1024.png` | macOS 형태를 적용한 아이콘 |
| `desktop/icons/<flavor>/icon-192.png` | Linux 트레이·첫 실행 화면 등 |
| `desktop/icons/tray-template.png` | macOS 메뉴 막대용 단색 템플릿 |

원본뿐 아니라 **변경된 생성 결과도 함께 커밋**합니다. 현재 CI는 빌드 전에 아이콘을 다시 생성하지 않습니다.
`public/icons`나 `desktop/icons`만 직접 수정하면 다음 생성 때 덮어써집니다.

**알림 배지와 macOS 메뉴 막대는 모든 채널이 PROD 원본을 기반으로 생성합니다.**
생성기는 밝은 부분을 단색 실루엣으로 추출하므로, 어두운 원본이나 복잡한 배경은 빈 이미지·잘못된
형태가 될 수 있습니다. 결과물을 직접 확인하고 필요하면 `silhouette()` 생성 규칙을 수정하세요.
STG / DEV별 메뉴 막대 모양까지 다르게 하려면 생성 경로와 `desktop/main.js`의 선택 로직도 변경해야 합니다.

### 4.3 앱 내부의 로고·문구는 별도 변경

아이콘 생성은 화면 안의 브랜드 텍스트를 자동으로 교체하지 않습니다.

- [`src/ui/Login.tsx`](../src/ui/Login.tsx): 현재 로그인 화면은 `<h1>orbits</h1>` 텍스트입니다.
  예를 들어 다음 JSX로 바꾸면 채널에 맞는 아이콘을 화면에도 표시할 수 있습니다.

  ```tsx
  <h1>
    <img src="/icons/icon-192.png" width={32} height={32} alt="" /> Acme Chat
  </h1>
  ```

  이미지 파일은 채널 빌드에 따라 바뀌지만, 여기 직접 쓴 `Acme Chat` 텍스트는 자동으로 채널 이름이 되지 않습니다.
- [`desktop/setup.html`](../desktop/setup.html): 로고 이미지는 `icons/<flavor>/icon-192.png`를 사용합니다.
  `<title>`, 기본 `<span>`, `name.textContent` 및 한국어·일본어·영어·독일어 안내 문구를 함께 바꿉니다.
  이 화면의 이름은 패키지 `productName`에서 자동으로 읽지 않습니다.
- [`desktop/main.js`](../desktop/main.js)의 `STRINGS`: 트레이 메뉴의 `Open orbits` 등 네 언어 문구를 검토합니다.
- [`src/platform/desktop.ts`](../src/platform/desktop.ts): 서버에 보이는 장치 이름의 브랜드를 검토합니다.
- [`src/sw/sw.ts`](../src/sw/sw.ts): 알림 제목의 브랜드 fallback을 검토합니다.

`rg -n 'orbits' src/ui src/platform src/sw desktop/setup.html desktop/main.js`로 남은 문구를 확인할 수 있습니다.
단, `src/gen`의 Protobuf 경로나 저장소·캐시·DB 키를 브랜드 문자열이라고 일괄 치환하지는 마세요.
브라우저 DB 이름을 바꾸면 기존 로그인·로컬 메시지·암호화 상태를 읽지 못할 수 있습니다.

## 5. 데스크톱 이름·앱 ID·프로필 변경

### 5.1 새 제품: 기본 ID와 실행 파일명 분리

[`desktop/package.json`](../desktop/package.json)에서 `build.appId`를 소유한 도메인 기반의 값으로 변경합니다.
이 문서의 예제는 `com.acme.chat.desktop`입니다.

```json
{
  "build": {
    "appId": "com.acme.chat.desktop"
  }
}
```

위 코드는 수정할 필드만 보여 줍니다. 기존 `build.files`, 플랫폼별 타깃 등 나머지 설정은 유지하세요.

`build.productName`만 바꿔서는 최종 빌드 이름이 바뀌지 않습니다. `build-config.mjs`가 덮어씁니다.
`package.json` 최상위 `productName`은 `npm start` 같은 **미패키징 실행**에도 쓰이므로 필요하면 바꿉니다.
최상위 `name`을 변경했다면 npm으로 `desktop/package-lock.json`의 패키지 정보도 동기화하세요.
`description`, `author`, `homepage`도 자신의 배포 정보로 검토합니다.

[`desktop/flavors.json`](../desktop/flavors.json)의 예제:

```json
{
  "prod": { "productName": "Acme Chat", "appIdSuffix": "", "executable": "acme-chat", "server": "" },
  "stg": { "productName": "Acme Chat STG", "appIdSuffix": ".stg", "executable": "acme-chat-stg", "server": "" },
  "dev": { "productName": "Acme Chat DEV", "appIdSuffix": ".dev", "executable": "acme-chat-dev", "server": "" }
}
```

- 실행 파일명은 소문자 영문·숫자·하이픈 형태를 권장합니다. Linux 패키지명과 `.desktop` 이름에도 쓰입니다.
- `server`는 self-hosted 첫 실행 화면의 **기본 입력값**일 뿐, 서버 고정 설정이 아닙니다.
- PROD / STG / DEV 키는 그대로 두세요. 새 채널 추가는 아이콘 생성기·Vite·CI·테스트까지 추가 작업이 필요합니다.

`build-config.mjs`가 조합하는 PROD / STG 결과는 다음과 같습니다.

| 종류 | 표시 이름 | 최종 앱 ID | Linux 패키지·실행 파일명 |
|---|---|---|---|
| PROD official | Acme Chat | `com.acme.chat.desktop.official` | `acme-chat-official` |
| STG official | Acme Chat STG | `com.acme.chat.desktop.stg.official` | `acme-chat-stg-official` |
| PROD self-hosted | Acme Chat Self-hosted | `com.acme.chat.desktop` | `acme-chat` |
| STG self-hosted | Acme Chat STG Self-hosted | `com.acme.chat.desktop.stg` | `acme-chat-stg` |

다운로드 파일에는 edition도 붙습니다. 예를 들어 PROD self-hosted DEB는
`acme-chat-self-hosted-<version>-amd64.deb`입니다. 패키지명·실행 파일명·다운로드 파일명은 서로 다릅니다.
이름을 바꾸더라도 official/self-hosted 앱이 대소문자만 다르게 되지 않도록 하세요.

### 5.2 기존 제품: 표시 이름만 바꿀 때

`desktop/flavors.json`의 `productName`은 **기존 프로필 경로 계산에도 사용**됩니다.
이 값을 무심코 바꾸면 앱이 새 사용자처럼 시작할 수 있습니다. 앱 ID만 유지한다고 해결되지 않습니다.

기존 데이터를 유지하며 이름만 바꾸려면 `desktop/build-config.mjs`의 표시 이름 계산을 별도로 바꾸고,
`profileName` 계산은 유지하는 방식을 사용하세요. 예를 들어 `displayName` 정의만 다음처럼 바꿉니다.

```js
const displayName = {
  prod: 'Acme Chat',
  stg: 'Acme Chat STG',
  dev: 'Acme Chat DEV',
}[flavor]
```

현재 기본 설정도 `Orbits`로 표시하되 기존 `orbits Official` 프로필을 사용하도록 되어 있습니다.
`profileName`은 사용자에게 보이는 앱 이름이 아닙니다. `desktop/main.js`가 이 값을 사용해 기존
`appData` 아래의 사용자 데이터 디렉터리를 선택합니다. 테스트용 `ORBITS_DESKTOP_USER_DATA`가 있으면 그것이 우선합니다.

커스텀 고정 서버 빌드의 표시 이름도 바꾸려면 `productName`의 `customId` 분기를 별도로 검토하세요.
이 분기는 현재 `profileName`을 표시 이름으로도 사용합니다. 표시 이름을 분리하더라도 프로필 경로는 유지해야 합니다.

새 제품으로 분리하려는 경우에는 반대로 **고유한 `profileName`도 필요**합니다. 앱 ID만 다르고
프로필 이름이 같으면 Electron 사용자 데이터가 공유될 수 있습니다. 이미 배포한 제품의 프로필을
변경해야 한다면 백업·마이그레이션 정책을 먼저 정하세요. 특히 로컬 암호화 상태를 임의로 삭제하지 마세요.

## 6. 서버 선택과 빌드 예제

명령은 저장소 루트에서 실행합니다. 앞에서 아이콘 생성과 의존성 설치를 마쳐야 합니다.

```bash
# Linux: 사용자가 서버를 선택하는 PROD 앱
(cd desktop && node build.mjs linux-deb prod self-hosted)
(cd desktop && node build.mjs linux-appimage prod self-hosted)

# Linux: 회사 서버에 고정한 STG 앱
(cd desktop && ORBITS_FIXED_SERVER_URL=https://chat.example.com node build.mjs linux-deb stg self-hosted)

# macOS: 개발·내부 확인용 ad-hoc 서명. Apple 공증은 하지 않음
(cd desktop && ORBITS_FIXED_SERVER_URL=https://chat.example.com node build.mjs mac prod self-hosted)

# macOS: Developer ID 서명 + Apple 공증. 인증서·공증 환경변수 필요
(cd desktop && ORBITS_FIXED_SERVER_URL=https://chat.example.com node build.mjs mac-signed prod self-hosted)

# Windows: 서명 없는 테스트 설치 프로그램
(cd desktop && node build.mjs win prod self-hosted)
```

결과는 `desktop/dist/`에 생성됩니다. Linux는 현재 CI 기준 amd64/x86_64, macOS는 Universal,
Windows는 x64입니다. 다른 아키텍처를 지원하려면 패키저 타깃과 릴리스 검증·링크도 함께 수정하세요.

`ORBITS_FIXED_SERVER_URL`은 **PWA와 API가 함께 제공되는 HTTPS origin**만 받습니다.
경로·쿼리·자격 증명은 넣지 않으며, HTTP는 loopback 테스트 주소만 허용합니다.
고정 URL 빌드는 서버 선택을 막고, URL 해시로 앱 ID·프로필·파일명을 추가 분리합니다.

`official`은 현재 모든 채널에서 `https://web.orbits-chat.team`에 고정되며 다른 URL로 덮어쓰면 실패합니다.
회사 서버용 빌드에는 위의 `self-hosted` + 고정 URL 방식을 사용하세요. 포크 자체의 공식 서비스를 운영할
때에만 `build-config.mjs`의 `OFFICIAL_SERVER`를 변경하고, 공식 PROD / STG가 같은 서버에 연결되는
정책과 4개 언어의 릴리스 안내도 함께 검토하세요.

macOS 배포용 인증서·공증, Windows 서명 설정은 [README의 플랫폼별 빌드 설명](../README.md#macos)을 참고하세요.
Linux DEB / AppImage 배포에는 별도 코드 서명 인증서가 필수는 아닙니다.

### PWA 배포는 별도입니다

```bash
# 정적 파일 빌드: 결과는 루트 dist/
ORBITS_FLAVOR=prod ORBITS_S3_ORIGIN=https://files.example.com npm run build

# STG Docker 이미지. 이미지 안의 nginx가 CSP와 프록시 설정을 런타임에 적용
# (ORBITS_FLAVOR는 docker run 변수가 아니라 빌드 인자)
docker build --build-arg ORBITS_FLAVOR=stg -t acme-chat-pwa:stg .
```

직접 정적 파일을 배포할 때 `ORBITS_S3_ORIGIN`은 빌드 시 CSP에 들어갑니다. Docker 이미지에서는
`ORBITS_UPSTREAM`과 `ORBITS_S3_ORIGIN`을 런타임에 지정합니다. 자세한 프록시 예제는
[README](../README.md#deployment-behind-your-own-proxy)에 있습니다.

PWA에 임의 API 서버를 지정하는 `ORBITS_API_URL` 같은 설정은 현재 없습니다. **PWA와 API는 같은 origin**이어야
하며, 데스크톱의 고정 서버 변수는 웹 빌드의 API 주소 설정이 아닙니다. 운영 PWA 설치·서비스 워커에는 HTTPS도 필요합니다.

## 7. 검증과 배포 체크리스트

```bash
npm run typecheck
npm test
node --test desktop/test/*.mjs
ORBITS_FLAVOR=prod npm run build
# 결과를 확인한 뒤 STG도 별도로 빌드: 같은 dist/를 덮어씁니다.
ORBITS_FLAVOR=stg npm run build
```

포크의 브랜드·ID를 바꾸면 기존 테스트의 `Orbits` 이름, 앱 ID 등의 기대값도 의도한 계약에 맞게 갱신해야 합니다.
특히 `desktop/test/build-config.mjs`, `desktop/test/profile-path.mjs`, `dev/desktop-e2e.mjs`를 검토하세요.
검증을 통째로 제거하지 말고 **새 이름·ID의 고유성, 기존 프로필 유지, 서버 고정 여부**를 계속 검사하세요.

- [ ] `dist/index.html`의 제목, `dist/manifest.webmanifest`의 이름·ID·색상이 채널별로 맞는다.
- [ ] `dist/icons/`와 `desktop/icons/`가 새 원본을 반영한다. 밝은/어두운 배경에서 모두 확인했다.
- [ ] 로그인 화면·첫 실행 화면·트레이·알림에 이전 브랜드가 의도치 않게 남지 않는다.
- [ ] 새 브라우저 프로필에서 PWA 설치 이름·아이콘을 확인했다.
- [ ] 기존 브라우저 프로필에서 서비스 워커 업데이트 후에도 새 화면을 확인했다.
- [ ] 데스크톱 실제 설치 파일의 런처·Dock·작업 표시줄·앱 정보에서 이름과 아이콘을 확인했다.
- [ ] 원본, PROD / STG, official / self-hosted 간 앱 ID·패키지명·프로필이 의도대로 분리된다.
- [ ] 기존 앱 업데이트라면 로그인·서버 설정·로컬 암호화 상태가 보존된다.
- [ ] macOS 서명·공증, Windows 서명 검증은 **변경 후 빌드한 파일**을 대상으로 수행했다.

아이콘이 즉시 바뀌지 않으면 빌드 산출물부터 확인하고 브라우저·OS의 설치 아이콘 캐시를 점검하세요.
PWA 재설치가 필요할 수 있지만, 기존 사용자에게 사이트 데이터 삭제를 일괄 안내하지는 마세요.
이 작업은 로그인과 로컬 암호화 상태를 잃게 할 수 있습니다. 테스트용 별도 프로필에서 먼저 재현하세요.
`npm run e2e` / `npm run e2e:desktop`은 테스트 스택 DB를 초기화하므로 운영 환경에 연결하지 않습니다.

### 포크의 Release 페이지와 CI

공개 워크플로는 미리보기 릴리스도 PROD의 official / self-hosted 두 버전만 빌드해 게시합니다. STG와 DEV는 로컬에서 빌드할 수 있습니다.
회사 서버 고정 커스텀 빌드는 기본 공개 매트릭스에 포함되어 있지 않습니다.

- `desktop/release-notes.mjs`: 제목·이미지 설명·설치 명령의 파일명 예제를 새 브랜드로 수정합니다.
  다운로드 표와 예상 파일 목록은 `flavors.json`의 실행 파일명으로 계산하지만,
  설치 명령 예시의 `orbits-official-...`은 현재 하드코딩되어 있습니다.
- `desktop/release-locales.mjs`: 한국어·일본어·영어·독일어의 브랜드 설명·정책을 일치시킵니다.
- `.github/workflows/desktop-release.yml`: Release 제목, 공개 채널, 서버 정책·서명 Secrets를 검토합니다.
  표준 에디션과 다른 파일을 올리려면 릴리스 파일 검증 규칙도 함께 변경해야 합니다.
- 웹 버전은 루트 `package.json`, 데스크톱 버전은 `desktop/package.json`과 해당 lockfile을 맞춥니다.
  태그 규칙과 네이티브 서명 Secrets 이름은 [README](../README.md#windows-and-official-releases)를 참고하세요.

브랜드 설정이나 문서만 수정해도 **이미 게시된 설치 파일은 바뀌지 않습니다.** 새 버전으로 빌드·서명·검증 후
배포하세요. 기존 태그·자산을 조용히 교체하지 말고, 어떤 버전부터 변경됐는지 릴리스에 명시하는 것을 권장합니다.
