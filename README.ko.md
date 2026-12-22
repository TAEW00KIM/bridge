# Bridge

[![CI](https://github.com/TAEW00KIM/bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/TAEW00KIM/bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/TAEW00KIM/bridge)](https://github.com/TAEW00KIM/bridge/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) | [한국어](README.ko.md)

**Claude Code(`claude`), Antigravity(`agy`), Codex(`codex`) CLI를 하나의 워크스페이스에서 운영하는 Chat-first macOS 데스크톱 앱과 모바일 PWA입니다.**

기존 멀티 에이전트 오케스트레이터 대부분이 터미널 분할(`tmux`)이나 칸반 보드 중심인 것과 달리, Bridge는 **대화형 Chat-first UI**에 집중합니다. 깔끔한 스트리밍 문단 분리, 접이식 도구 실행 타임라인, 인라인 교차 검증(`PASS / REVISE`), 서로 띄우고 메시지를 주고받고 결과를 보고하는 세션, 원클릭 권한 승인, 필요할 때만 여는 우측 패널(Git Diff, 문서 미리보기, 브라우저, PTY 터미널)을 하나의 경량 앱에 담았습니다.

16GB RAM 맥북에서 무거운 데스크톱 에이전트 앱을 여러 개 동시에 띄우는 부담을 줄이면서, 기존 로컬 CLI 구독과 규칙, 스킬, MCP 서버 설정을 그대로 유지하기 위해 만들었습니다.

![Bridge Chat-first Desktop UI](docs/screenshots/desktop-chat.png)

*주 Claude 세션이 하위 세션 두 개를 띄우고, 돌아온 Codex 점검 보고를 읽은 뒤 아직 실행 중인 Gemini 세션에 후속 요청을 대기열로 보낸 화면입니다. 사이드바에는 부모 아래 하위 세션과 Claude, Gemini 사용량이 보입니다.*

## 왜 Chat-first UI인가요?

| | 터미널 분할 / 칸반 도구 | Bridge (Chat-first) |
| --- | --- | --- |
| **기본 화면** | 원시 터미널 로그 또는 티켓 보드 | 구조화된 도구 카드와 응답이 정리된 깔끔한 채팅 스레드 |
| **멀티 CLI 전환** | 창을 오가며 수동 복사 | 한 스레드 안에서 `claude`, `agy`, `codex` 전환 및 페어 운영 |
| **교차 검증** | 탭을 오가며 수동 리뷰 | 주 에이전트와 검증기를 짝지어 `VERDICT: PASS / REVISE` 자동 판정 |
| **여러 세션 운영** | 터미널을 하나씩 열어 직접 확인 | 세션이 하위 세션을 띄우고, 바쁜 세션에는 메시지를 대기열로 보내고, 끝나면 부모 스레드로 보고가 돌아옴 |
| **모바일 제어** | 폰에서 터미널 화면 확인이 불편함 | 별도 앱 설치 없이 Tailscale PWA로 스와이프와 탭 승인 지원 |
| **언어 지원** | 영어 전용 | 상단 바에서 **KO / EN** 즉시 전환 (초성 `/go` 점프 포함) |

## 스크린샷

<details open>
<summary><strong>페어 모드 + 실시간 Git Diff 드로어 &amp; 모바일 PWA</strong></summary>

![Bridge Desktop with Live Git Diff Drawer](docs/screenshots/desktop-drawer.png)

*페어 모드: Claude가 고치고 Codex가 diff를 검증해 `PASS`를 돌려주며, 우측 드로어에 작업 트리 diff가 보입니다.*

<p align="center">
  <img src="docs/screenshots/mobile-pwa.png" alt="Bridge Mobile PWA" width="320" />
</p>

<p align="center"><em>폰에서 본 주 세션: 띄운 하위 세션과, 머리 줄에 상태가 붙은 하위 세션 보고가 보입니다.</em></p>

</details>

## 주요 기능

- **Chat-first 멀티 CLI 통합**: `claude`, `agy`(상주 ACP 데몬), `codex`를 하나의 React + Electron 앱에서 제어합니다. 설치된 CLI를 자동 감지하며 UI에서 기본 프로바이더를 직접 고를 수 있습니다.
- **페어 모드와 교차 검증**: 주 에이전트와 독립 검증기(수동 `/verify` 또는 코드 변경 시 자동 검증)를 묶어 `VERDICT: PASS / REVISE` 배지, REVISE 처리(`자동 회송` / `나만 보기`), 검증기 테스트 실행 허용 토글을 제공합니다.
- **자체 내장 Bridge MCP 서버 (`server/mcp-bridge.ts`)**: `bridge_list_projects`, `bridge_list_sessions`, `bridge_spawn_session`, `bridge_get_session`, `bridge_send_to_session`, `bridge_check_inbox`, `bridge_close_session`, `bridge_render_surface` 도구를 제공해 에이전트가 하위 세션을 생성, 조회, 지시하고, 긴 턴 중에도 받은 메시지와 보고를 확인하며, 대화 안에 인터랙티브 Surface 카드(표, 체크리스트, 지표, 액션 버튼)를 렌더링하고, 끝난 하위 세션을 부모 세션이 닫을(아카이브/삭제) 수 있습니다. (선택적 macOS Computer Use 도구 `computer_*` 포함)
- **서로 협업하는 세션**: 하위 세션이 끝나거나 실패하거나 사용자 확인을 기다리면 부모 세션에 짧은 보고가 새 메시지로 들어옵니다. 실행 중인 세션에 보낸 메시지는 서버 대기열(`대기 N번`)에서 기다리며, 취소하거나 바로 보내거나 실행 중인 턴에 끼워 넣을 수 있습니다. 각 대화에는 그 세션이 띄우고 보내고 닫은 세션이 줄로 남고, 줄을 누르면 해당 세션으로 이동합니다.
- **Diff 리뷰 투어, 통합 리뷰 큐, 워크트리 머지백**: 변경 파일을 의도 순(`core`, `interface`, `ui`, `tests`, `docs`)으로 묶어 파일별 접기와 인라인 줄 코멘트 일괄 전송을 지원합니다. 미션 보드의 리뷰 큐에서 승인 대기, 결정 플래그, 워크트리 변경을 한 번에 점검하고, `git merge-tree` 충돌 미리보기와 squash/병합 및 정리, APFS CoW `node_modules` 복제로 워크트리를 바로 합칠 수 있습니다.
- **실행 안정성 가드레일**: 사용량 한도를 고려한 자동 프로바이더 폴백과 순서 설정(`claude`, `agy`, `codex`), 턴 종료 결정 플래깅(범위 축소, 우회 구현, 미검증 단정, 위험 도구 실행)과 원클릭 수정 지시, 반복 오류와 무편집 루프를 감지하는 턴 와치독, 턴 종료 경량 정적 진단(`tsc`, `go vet`, `ruff`)과 검증기 주입을 제공합니다.
- **필요할 때 여는 우측 드로어와 스킬 런처**: 평소에는 대화에 집중하고, 필요할 때만 실시간 Git Diff 리뷰 투어, 문서 미리보기(확대/축소), 임베디드 브라우저, PTY 터미널(`xterm.js`, 앱 테마를 따르고 붙여넣은 글을 검은 덩어리 대신 은은하게 강조), 분류형 스킬 런처(내 스킬 / 플러그인 / 프로젝트 원클릭 실행), 파일 우클릭 메뉴(Finder에서 보기, 에디터로 열기, 파일 복사, 경로 복사)를 엽니다.
- **선택적 macOS Live Activity 컴패니언 (`live-activity/`)**: macOS 27.3+ Dynamic Island용 네이티브 SwiftUI 앱(`npm run install:live`)으로 실행 중 세션 수, 자동 압축 상태, 승인 요청 원클릭 허용/거절, Mac CPU/RAM/Disk 수치, 프로바이더 사용량 한도를 표시하고 `bridge://` 딥링크로 해당 세션을 바로 엽니다.
- **Tailscale 소유자 검증 모바일 PWA**: 로컬 Tailscale을 감지해 본인 소유 기기만(`tailscale whois`) 접속을 허용하며, 모바일에서 스와이프 전환과 권한 승인이 가능합니다. 화면 왼쪽 절반에서 오른쪽으로 밀면 세션 목록이 열리고, 입력창은 iOS 키보드 위에 붙어 있습니다.
- **설정 창**: 기본 제공자, 모델, 추론 강도, 권한, 페어 검증, 실행 제한과 압축, 채팅과 코드 글꼴, 테마, 패널 폭, 터미널 모양, 알림, 고급 옵션을 한 창에서 바꿉니다. 공통 값은 서버에 저장돼 재시작 없이 적용되고, 글꼴과 테마와 배치는 기기마다 따로 저장됩니다. 휴대폰에서도 같은 설정 창을 씁니다.
- **데스크톱과 휴대폰 알림**: 완료, 오류, 승인, 질문, 하위 세션 보고 중 알림을 받을 이벤트와 세션 범위, 소리를 고릅니다. 설정 > 고급에서 HTTPS 주소(4174 포트의 Tailscale 인증서)를 켜면 홈 화면 앱으로 웹 푸시를 받을 수 있고, 기존 HTTP 주소와 소유자 검증은 그대로입니다.
- **사용량과 유지 관리**: 사이드바에 Claude와 Gemini(`agy`)의 5시간, 주간 한도 사용량을 보여 줍니다. 6시간마다 `claude update`를 실행해 쉬고 있는 워커를 새 버전으로 바꾸고, Neon과 Codex의 최신 모델을 쓰던 세션은 CLI 목록에 새 버전이 나오면 그 버전으로 옮기고(설정 > 모델에서 끌 수 있음), `/compact`는 긴 세션의 문맥을 실제로 줄입니다.
- **한국어 / 영어 전환과 스마트 입력창**: 상단 바 `KO / EN` 토글, 채팅창 자동 포매팅(`1. ` + `Shift+Enter` -> `2. `, `->` -> `→`, Backspace 되돌리기), 창 어디서나 드래그앤드롭 첨부(이미지, PDF, 엑셀과 CSV, 워드, 파워포인트, 한글 문서, 텍스트 파일) 및 말풍선 이미지 썸네일(누르면 전체 화면 보기), 에이전트 질문(`AskUserQuestion`, AGY elicitation)에 답하는 선택 카드, `Cmd+K` 빠른 이동(한글 초성 검색 지원), 메시지 되돌리기, 슬래시 명령어(`/spawn`, `/verify`, `/clear`, `/compact`, `/handoff`, `/fork`, `/export`)를 제공합니다.

## 사전 요구사항

- **Node.js 22+** (내장 `node:sqlite` 사용)
- **macOS** (`/Applications/Bridge.app` 패키징 및 선택적 macOS Computer Use MCP 용도)
- *(선택)* **Xcode Command Line Tools (`swiftc`)**: macOS Computer Use 헬퍼 빌드용이며, 없으면 빌드 시 자동으로 건너뜁니다.
- 로컬에 설치 및 인증된 CLI 중 1개 이상 (`claude`, `agy`, `codex`)
- *(선택)* 원격 모바일 PWA 접속용 Tailscale CLI

## 빠른 시작

### macOS 앱 다운로드 (권장)

[GitHub Releases](https://github.com/TAEW00KIM/bridge/releases/latest)에서 Apple 공증(Developer ID 서명 및 스테이플링)이 완료된 Apple Silicon용 `.dmg`를 내려받아 **Bridge**를 응용 프로그램 폴더에 옮겨 바로 실행할 수 있습니다. 별도의 Node.js 설치가 필요 없으며 데이터는 `~/Library/Application Support/Bridge/data`에 저장됩니다.

v0.6.0부터는 앱이 스스로 업데이트합니다. 켤 때와 6시간마다 GitHub Releases를 확인해 새 버전을 뒤에서 내려받고, 실행 중인 세션과 백그라운드 작업이 없을 때 재시작을 알려 줍니다. 재시작하지 않으면 다음에 열 때 적용됩니다. 설정 > 고급 > Bridge 업데이트에서 지금 확인하거나 자동 확인을 끌 수 있습니다. v0.5.0 이하에는 업데이트 기능이 없으니 v0.6.0은 한 번 직접 설치해야 합니다.

### 소스에서 직접 실행

```bash
git clone https://github.com/TAEW00KIM/bridge.git
cd bridge
npm install
```

### 개발 모드 실행 (웹 + 서버)

```bash
# 터미널 1: API 및 SSE 서버 (:4173)
npm run dev:server

# 터미널 2: Vite 프론트엔드
npm run dev:web
```

### Electron 데스크톱 앱으로 실행

```bash
npm run build
npm run app
```

### macOS `/Applications/Bridge.app` 설치 및 업데이트

```bash
npm run install:app
# 실행 중인 세션이 없을 때 안전하게 재빌드 후 교체
npm run update:app
```

### 독립 실행형 macOS `.dmg` 빌드 및 Apple 공증

독립 실행형 번들은 Electron 내장 Node.js 런타임(`ELECTRON_RUN_AS_NODE=1`)을 사용해 별도 Node 설치 없이 실행되며, 데이터는 `~/Library/Application Support/Bridge/data`에 저장됩니다.

```bash
# 로컬 테스트용 독립 DMG 생성 (ad-hoc 서명)
node scripts/build-dmg.mjs --ad-hoc

# Developer ID 서명 + Apple 공증(notarytool) + 스테이플링
BRIDGE_NOTARY_KEY=/path/to/AuthKey.p8 BRIDGE_NOTARY_KEY_ID=<ID> BRIDGE_NOTARY_ISSUER=<UUID> npm run release:dmg
```

`release/`에는 `.dmg` 말고도 `Bridge-<버전>-darwin-arm64.zip`과 `releases-darwin-arm64.json`이 생깁니다. 세 파일을 모두 `v<버전>` 태그의 GitHub 릴리즈에 올립니다. 설치된 앱은 `releases/latest/download/`의 JSON을 읽고, zip은 태그가 붙은 릴리즈에서 받습니다. 버전은 `x.y.z` 형식이어야 합니다.

## 환경변수 설정

설정 없이 바로 실행되며, 선택 환경변수는 [`.env.example`](.env.example)에 정리되어 있습니다.

| 변수 | 설명 |
| --- | --- |
| `PORT` | 로컬 서버 포트 (기본 `4173`) |
| `BRIDGE_DB_PATH` | SQLite DB 경로 (기본 `./.data/bridge.sqlite`) |
| `BRIDGE_DEFAULT_PROVIDER` | 기본 프로바이더 (`claude`, `agy`, `codex` 중 선택. 미설정 시 설치된 CLI 자동 감지) |
| `BRIDGE_EXTRA_SHORTCUTS` | 폴더 탐색기 추가 단축키 (`label=/path,label2=~/path`) |
| `BRIDGE_GROUP_RULES` | 프로젝트 그룹 자동 분류 규칙 (`keyword:GroupName,...`) |
| `BRIDGE_NOTIFY_WEBHOOK_URL` | 승인 및 장시간 작업 완료 알림용 선택 HTTPS 웹훅 |
| `BRIDGE_NOTIFY_WEBHOOK_TOKEN` | 웹훅 Bearer 토큰 |
| `BRIDGE_BUNDLE_ID` | `install:app`과 `build:dmg`용 macOS 번들 ID 오버라이드 |
| `BRIDGE_ENABLE_COMPUTER_USE` | `1`로 설정 시 macOS Computer Use MCP 도구(`computer_*`) 활성화 (기본 비활성) |

## 보안 구조

- HTTP 서버는 `127.0.0.1`과 활성 Tailscale IP에만 바인딩됩니다.
- Tailscale 원격 요청은 `tailscale whois`로 본인 소유 기기인지 확인합니다.
- 디렉터리 탐색 API는 `$HOME` 내부로만 제한됩니다.
- 외부 출처 `POST`(`Sec-Fetch-Site: cross-site`)와 허용되지 않은 `Host` 헤더는 `403`으로 차단됩니다.
- 저장소에 API 키나 토큰을 저장하지 않으며, 각 CLI의 기존 로컬 인증을 그대로 사용합니다.

## 테스트 및 빌드

```bash
npm run typecheck
npm test
npm run build
```

README 스크린샷은 가상의 데모 데이터로 찍습니다. `node scripts/demo-screenshots.mjs`가 임시 DB에 데모 데이터를 넣고, 별도 포트와 가짜 CLI로 격리한 서버를 띄워 `docs/screenshots/`를 다시 만듭니다(먼저 `npm run build:web`, `npm i --no-save playwright-core`).

## 라이선스

[MIT](LICENSE)
