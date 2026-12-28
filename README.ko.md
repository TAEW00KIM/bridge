# Bridge

[![CI](https://github.com/TAEW00KIM/bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/TAEW00KIM/bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/TAEW00KIM/bridge)](https://github.com/TAEW00KIM/bridge/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) | [한국어](README.ko.md)

**Claude Code(`claude`), Antigravity(`agy`), Codex(`codex`) CLI를 하나의 워크스페이스에서 운영하는 Chat-first macOS 데스크톱 앱과 모바일 PWA입니다.**

기존 멀티 에이전트 오케스트레이터 대부분이 터미널 분할(`tmux`)이나 칸반 보드 중심인 것과 달리, Bridge는 **대화형 Chat-first UI**에 집중합니다. 깔끔한 스트리밍 문단 분리, 접이식 도구 실행 타임라인, 인라인 교차 검증(`PASS / REVISE`), 서로 띄우고 메시지를 주고받고 결과를 보고하는 세션, 원클릭 권한 승인, 필요할 때만 여는 우측 패널(Git Diff, 문서 미리보기, 브라우저, PTY 터미널)을 하나의 경량 앱에 담았습니다.

16GB RAM 맥북에서 무거운 데스크톱 에이전트 앱을 여러 개 동시에 띄우는 부담을 줄이면서, 기존 로컬 CLI 구독과 규칙, 스킬, MCP 서버 설정을 그대로 유지하기 위해 만들었습니다.

![Bridge Chat-first Desktop UI](docs/screenshots/desktop-chat.png)

*주 Claude 세션이 하위 세션 두 개를 띄우고, 돌아온 Codex 점검 보고를 읽고, 실행 중인 Gemini 세션에 후속 요청을 대기열로 보낸 뒤, 둘 다 보고하자 끝난 하위 세션을 닫은 화면입니다. 사이드바에는 부모 아래 하위 세션과 Claude, Gemini 사용량이 보입니다.*

## 왜 Chat-first UI인가요?

| | 터미널 분할 / 칸반 도구 | Bridge (Chat-first) |
| --- | --- | --- |
| **기본 화면** | 원시 터미널 로그 또는 티켓 보드 | 구조화된 도구 카드와 응답이 정리된 깔끔한 채팅 스레드 |
| **멀티 CLI 전환** | 창을 오가며 수동 복사 | 한 스레드 안에서 `claude`, `agy`, `codex` 전환 및 페어 운영 |
| **교차 검증** | 탭을 오가며 수동 리뷰 | 주 에이전트와 검증기를 짝지어 `VERDICT: PASS / REVISE` 자동 판정. Claude가 일하면서 옆에 연 두 번째 모델(Neon)에게 묻기도 함 |
| **여러 세션 운영** | 터미널을 하나씩 열어 직접 확인 | 세션이 하위 세션을 띄우고, 바쁜 세션에는 메시지를 대기열로 보내고, 끝나면 부모 스레드로 보고가 돌아옴 |
| **모바일 제어** | 폰에서 터미널 화면 확인이 불편함 | 별도 앱 설치 없이 Tailscale PWA로 스와이프와 탭 승인 지원 |
| **언어 지원** | 영어 전용 | 설정에서 **KO / EN** 즉시 전환 (초성 `/go` 점프 포함) |

## 스크린샷

<details open>
<summary><strong>Claude 옆의 Neon, 페어 모드 + 실시간 Git Diff 드로어 &amp; 모바일 PWA</strong></summary>

![두 칸으로 나란히 보는 Claude와 Neon](docs/screenshots/desktop-neon.png)

*왼쪽의 Claude가 일하는 도중 오른쪽의 Neon(Gemini 모델)에게 묻습니다. 물음과 답이 나란히 놓이고, 입력창의 "Claude에게 / Neon에게"로 누구에게 말할지 고릅니다.*

![Bridge Desktop with Live Git Diff Drawer](docs/screenshots/desktop-drawer.png)

*페어 모드: Claude가 고치고 Codex가 diff를 검증해 `PASS`를 돌려주며, 우측 드로어에 작업 트리 diff가 보입니다.*

<p align="center">
  <img src="docs/screenshots/mobile-pwa.png" alt="Bridge Mobile PWA" width="320" />
</p>

<p align="center"><em>폰에서 본 주 세션: 띄운 하위 세션과, 상태와 함께 한 줄로 접힌 하위 세션 보고가 보입니다.</em></p>

![봇과 봇이 적어 둔 것](docs/screenshots/desktop-bot.png)

*봇과 봇이 지니고 있는 것: 예약, 기억, 나에 대해 아는 것, 역할. 모두 직접 고칠 수 있습니다.*

</details>

## 주요 기능

- **Chat-first 멀티 CLI 통합**: `claude`, `agy`(상주 ACP 데몬), `codex`를 하나의 React + Electron 앱에서 제어합니다. 설치된 CLI를 자동 감지하며 UI에서 기본 프로바이더를 직접 고를 수 있습니다. 하위 에이전트의 출력은 따로 보이고, 끊긴 세션은 저절로 되살립니다.
- **페어 모드와 교차 검증**: 주 에이전트와 독립 검증기(수동 `/verify` 또는 코드 변경 시 자동 검증)를 묶어 `VERDICT: PASS / REVISE` 배지, REVISE 처리(`자동 회송` / `나만 보기`), 검증기 테스트 실행 허용 토글을 제공합니다.
- **Claude 옆에 Neon 열기**: Neon은 Google의 Gemini 4 Neon 모델입니다. Antigravity CLI(`agy`)로 돌기 때문에 `claude`와 최신 `agy`(1.6 이상, `agy update`)를 모두 설치하고 로그인해 두어야 합니다([`agy` 설치 안내](https://antigravity.google/docs/getting-started/?tab=cli)). Claude 세션 위쪽의 **Neon 부르기**를 누르거나 `/neon`을 치거나 Claude에게 "네온이랑 같이 봐 줘"라고 하면 오른쪽 칸에 열립니다. 그 뒤로 Claude는 맡은 일 하나에 세 번까지 Neon에게 묻고 답을 받아 이어 갑니다. 나는 한쪽이 일하는 동안에도 어느 쪽에든 말할 수 있고, Neon과 주고받은 말은 다음 메시지를 보낼 때 Claude에게도 전해집니다. Neon은 최근 대화를 함께 받고 파일을 읽지만, 파일을 고치거나 명령을 실행하거나 내 MCP 서버를 쓰지 않습니다. 읽은 내용은 내 `agy` 계정으로 Google에 갑니다. 닫으면 한 칸으로 돌아옵니다. 봇과 그 아래 세션에서는 쓸 수 없고, 아이폰 앱에서는 한 칸으로 보입니다.
- **자체 내장 Bridge MCP 서버 (`server/mcp-bridge.ts`)**: `bridge_list_projects`, `bridge_list_sessions`, `bridge_spawn_session`, `bridge_get_session`, `bridge_send_to_session`, `bridge_check_inbox`, `bridge_close_session`, `bridge_render_surface`, `bridge_open_neon`, `bridge_ask_neon` 도구를 제공해 에이전트가 하위 세션을 생성, 조회, 지시하고, 긴 턴 중에도 받은 메시지와 보고를 확인하며, 대화 안에 인터랙티브 Surface 카드(표, 체크리스트, 지표, 액션 버튼)를 렌더링하고, 끝난 하위 세션을 부모 세션이 닫을(아카이브/삭제) 수 있습니다. (선택적 macOS Computer Use 도구 `computer_*` 포함)
- **서로 협업하는 세션**: 하위 세션이 끝나거나 실패하거나 사용자 확인을 기다리면 부모 세션에 짧은 보고가 새 메시지로 들어옵니다. 실행 중인 세션에 보낸 메시지는 서버 대기열(`대기 N번`)에서 기다리며, 취소하거나 바로 보내거나 실행 중인 턴에 끼워 넣을 수 있습니다. 각 대화에는 그 세션이 띄우고 보내고 닫은 세션이 줄로 남고, 줄을 누르면 해당 세션으로 이동합니다.
- **Diff 리뷰 투어, 통합 리뷰 큐, 워크트리 머지백**: 변경 파일을 의도 순(`core`, `interface`, `ui`, `tests`, `docs`)으로 묶어 파일별 접기와 인라인 줄 코멘트 일괄 전송을 지원합니다. 미션 보드의 리뷰 큐에서 승인 대기와 워크트리 변경을 한 번에 점검하고, `git merge-tree` 충돌 미리보기와 squash/병합 및 정리, APFS CoW `node_modules` 복제로 워크트리를 바로 합칠 수 있습니다.
- **실행 안정성 가드레일**: 사용량 한도를 고려한 자동 프로바이더 폴백과 순서 설정(`claude`, `agy`, `codex`), 반복 오류와 무편집 루프를 감지하는 턴 와치독, 턴 종료 경량 정적 진단(`tsc`, `go vet`, `ruff`)과 검증기 주입을 제공합니다.
- **필요할 때 여는 우측 드로어와 스킬 런처**: 평소에는 대화에 집중하고, 필요할 때만 실시간 Git Diff 리뷰 투어, 문서 미리보기(확대/축소), 임베디드 브라우저, PTY 터미널(`xterm.js`, 앱 테마를 따르고 붙여넣은 글을 검은 덩어리 대신 은은하게 강조), 분류형 스킬 런처(내 스킬 / 플러그인 / 프로젝트 원클릭 실행), 파일 우클릭 메뉴(Finder에서 보기, 에디터로 열기, 파일 복사, 경로 복사)를 엽니다.
- **답에 적힌 파일 열기**: 답에 적힌 경로를 누르면 옆 패널에서 미리 보고, 우클릭하면 Finder에서 보거나 기본 앱으로 엽니다. 에이전트는 `renders/a.mp4`처럼 경로의 끝부분만 적을 때가 많아, 대화에 나온 폴더, 세션의 폴더, 프로젝트에 등록한 폴더에서 찾아 줍니다. 여럿이면 어느 것인지 묻고, 없으면 찾아본 폴더를 보여 줍니다. 등록한 폴더 밖의 파일은 그 맥의 창에서만 찾고 폰에서는 찾지 않습니다. 열면 실행되는 파일(스크립트, 앱, 설치 파일, Finder 별칭)은 Bridge에서 열지 않으며, 에디터로 열거나 Finder에서 볼 수 있습니다.
- **선택적 macOS Live Activity 컴패니언 (`live-activity/`)**: macOS 27.3+ Dynamic Island용 네이티브 SwiftUI 앱(`npm run install:live`, `xcodegen`과 자신의 애플 서명 팀 필요)으로 실행 중 세션 수, 자동 압축 상태, 기다리는 승인(거기서 거절하거나 멈추고, 허용은 Bridge 창에서 함), Mac CPU/RAM/Disk 수치, 프로바이더 사용량 한도를 표시하고 `bridge://` 딥링크로 해당 세션을 바로 엽니다.
- **끊긴 작업 이어 하기**: 앱을 다시 켜거나 교체했을 때, 연결이 끊기거나 사용량 한도에 걸렸을 때 멈춘 곳부터 저절로 이어 갑니다(연달아 두 번까지). 명령을 실행하던 중이었거나 승인을 기다리던 작업은 먼저 물어보고, 에이전트에 어디까지 됐는지 확인하게 합니다. 직접 멈춘 작업은 잇지 않습니다. `npm run update:app -- --wait --pause`로 교체하면 도는 세션이 하던 명령까지만 마치고 새 앱에서 이어 갑니다.
- **곁가지 질문**: 작업이 도는 동안 `/btw 지금 어디까지 됐나요?`처럼 물으면, 하던 일을 멈추지 않고 그 대화를 아는 에이전트가 입력창 위에 짧게 답합니다. 질문과 답은 대화에 남지 않고, 이 질문으로는 명령을 실행하지 않습니다. Claude와 Gemini(agy) 세션에서 됩니다.
- **여러 맥 오가기**: 맥 앱에서 Tailscale 안의 다른 맥에서 도는 Bridge를 골라 봅니다. 맥마다 창이 하나씩 열리고, 다른 맥이 답을 기다리면 알려 줍니다. 다른 맥의 승인과 권한 변경에는 Touch ID를 묻습니다. 다른 맥에서 https 주소를 켜 두어야 합니다(설정 > 고급). 지금까지는 꾸며 낸 두 번째 맥으로 시험했습니다. 자세한 내용: [docs/devices.md](docs/devices.md), 켜 두는 방법: [docs/remote.md](docs/remote.md).
- **Tailscale 소유자 검증 모바일 PWA**: 로컬 Tailscale을 감지해 본인 소유 기기만(`tailscale whois`) 접속을 허용하며, 모바일에서 스와이프 전환과 권한 승인이 가능합니다. 화면 왼쪽 절반에서 오른쪽으로 밀면 세션 목록이 열리고, 입력창은 iOS 키보드 위에 붙어 있습니다.
- **아이폰 앱(`ios/`, 소스만 제공)**: 세션, 대화, Face ID를 거치는 승인, 봇, 예약, 공유 화면, 잠금 화면 현황이 있는 SwiftUI 앱입니다. 앱스토어에는 없으므로 자신의 애플 개발자 팀으로 직접 빌드합니다. 알림을 받으려면 자신의 애플 푸시 키와 다른 맥에서 도는 작은 발송 서버(`push-relay/`)가 필요하고, 없으면 앱은 되지만 알림이 울리지 않습니다. 위의 PWA에는 아무것도 필요 없습니다. 설계와 빌드 방법: [docs/ios-app.md](docs/ios-app.md), [docs/phone-push.md](docs/phone-push.md)
- **기억하는 봇**: 이름, 역할, 프로젝트를 정해 두면 대화가 바뀌어도 이어서 일합니다. 다음에 필요한 것을 기억과 스킬로 적어 두고, 지난 대화를 찾아보고, 코드 일은 작업 세션에 맡깁니다. 사용자의 확인을 기다리는 것은 옆 패널 한곳에 모이고, 봇이 고친 내용은 모두 내역에 남아 되돌릴 수 있습니다. Hermes Agent 프로필 폴더도 미리 본 뒤 가져올 수 있습니다. 폴더는 읽기만 하고, 예약은 꺼진 채로 들어옵니다.
- **예약으로 도는 봇**: 정한 시각이나 간격으로 저절로 시작합니다. 요일과 시간대를 고르고, 맥을 쓰고 있을 때나 새 커밋이 있을 때만 돌게 할 수 있습니다. 결과는 Bridge에 남기거나 메신저 대화로 받아 거기서 이어 묻습니다. 새로 알릴 것이 없으면 조용히 넘어가고, 봐야 할 곳을 보지 못했으면 문제없다고 하지 않고 한 번 알립니다. 하루 정리, 주간 보고, 서비스 점검 틀이 들어 있습니다.
- **말로 만드는 봇**: "매일 아침 9시에 이 저장소의 열린 이슈를 정리해 줘"처럼 한 문장을 적으면 이름, 역할, 폴더, 예약, 권한이 채워집니다. 보고 고친 뒤 만들고, 예약은 켜야 돕니다. 권한은 읽기만 하거나, 파일은 고치되 명령마다 묻는 것 가운데 하나로 시작합니다. Claude Code가 필요합니다.
- **살피는 봇**: 남은 세션(답을 기다리거나 끊기거나 오래 멈춘 것), 깃허브 저장소(실패한 CI, 열린 PR과 이슈), 공개 웹 페이지 가운데 하나를 Bridge가 먼저 읽고, 새로 생긴 것이 있을 때만 봇을 깨웁니다. 봇에는 도구 권한이 필요 없고, 새것이 없으면 모델도 쓰지 않습니다. Claude로 일하는 봇에서 되고, 저장소를 살피려면 `gh`에도 로그인되어 있어야 합니다. 예약이 찾은 것은 걸린 시간과 상관없이 폰으로 알립니다.
- **나눠 쓰는 봇**: 이름, 팀, 폴더처럼 사람마다 다른 값은 역할과 따로 적어 두므로, 봇을 파일로 내보낼 때 빠집니다. 파일에는 역할, 빈 양식, 예약, 고른 스킬만 들어가고 기억과 대화는 들어가지 않습니다. 받는 사람은 내용을 먼저 보고, 예약은 꺼진 채로 들어옵니다.
- **세션에서 봇 부르기**: 다른 세션이 봇에게 일을 맡길 수 있습니다(`bridge_list_bots`, `bridge_ask_bot`). 따로 연 대화에서 둘 중 좁은 권한으로 일하고, 답은 저절로 돌아옵니다. 회사 일을 맡은 봇의 이름, 기억, 결과는 회사 일을 하는 세션에만 보입니다.
- **선택적 텔레그램과 슬랙 연결**: 봇마다 텔레그램 대화방을 따로 두거나, 봇 하나를 슬랙 앱에 연결해 거기서 일을 맡기고 답, 승인, 질문을 받습니다. 처음에는 꺼져 있고, 밖으로 나가는 연결만 쓰며, 내가 추가한 사람의 1:1 메시지만 받습니다. 텔레그램을 연결하는 순서는 [docs/telegram.md](docs/telegram.md)에 있고, 슬랙은 설정 화면이 차례로 안내합니다. 둘 다 서비스 API를 흉내 낸 로컬 서버로 시험했고, 실제 텔레그램 봇이나 슬랙 워크스페이스로 끝까지 확인하지는 않았습니다.
- **말로 적기**: 입력창의 마이크로 말하면 커서 자리에 글로 적힙니다. 맥과 폰(https 주소)에서 되고, 보내는 것은 직접 누릅니다. 텔레그램에서 봇에게 보낸 음성 메시지도 알아듣고, 들은 내용을 먼저 보여 줍니다. 자신의 Gemini 키(설정 > 음성)를 씁니다. 5분까지의 녹음이 프로젝트, 세션, 봇의 이름과 함께 Google로 가며, 보관하지 말라고 요청하고 Bridge도 저장하지 않습니다. 회사 그룹 세션에서는 허용하기 전까지 꺼져 있습니다. 앱에서 실제 마이크로는 아직 써 보지 않았습니다.
- **설정 창**: 기본 제공자, 모델, 추론 강도, 권한, 페어 검증, 실행 제한과 압축, 채팅과 코드 글꼴, 테마, 패널 폭, 터미널 모양, 알림, 고급 옵션을 한 창에서 바꿉니다. 공통 값은 서버에 저장돼 재시작 없이 적용되고, 글꼴과 테마와 배치는 기기마다 따로 저장됩니다. 휴대폰에서도 같은 설정 창을 씁니다.
- **데스크톱과 휴대폰 알림**: 완료, 오류, 승인, 질문, 하위 세션 보고 중 알림을 받을 이벤트와 세션 범위, 소리를 고릅니다. 설정 > 고급에서 HTTPS 주소(4174 포트의 Tailscale 인증서)를 켜면 홈 화면 앱으로 웹 푸시를 받을 수 있고, 기존 HTTP 주소와 소유자 검증은 그대로입니다. 승인과 질문은 30분(설정 > 실행과 압축에서 변경) 동안 기다리고, 닫히기 5분 전과 닫힌 뒤에 알립니다. 답이 없던 요청은 실행하지 않으며, 에이전트에는 거부가 아니라 답이 없었다고 전합니다.
- **사용량과 유지 관리**: 사이드바에 Claude와 Gemini(`agy`)의 5시간, 주간 한도 사용량을 보여 줍니다. 6시간마다 `claude update`와 `codex update`를 실행해 쉬고 있는 Claude 워커를 새 버전으로 바꾸고(설정 > 고급), Gemini(`agy`)와 Codex의 최신 모델을 쓰던 세션은 CLI 목록에 새 버전이 나오면 그 버전으로 옮기고(설정 > 모델에서 끌 수 있음), `/compact`는 긴 세션의 문맥을 실제로 줄입니다.
- **한국어 / 영어 전환과 스마트 입력창**: 설정의 `KO / EN` 전환(맥의 메뉴와 대화상자, 오류 문구 상당수는 아직 한국어만), 채팅창 자동 포매팅(`1. ` + `Shift+Enter` -> `2. `, `->` -> `→`, Backspace 되돌리기), 창 어디서나 드래그앤드롭 첨부(이미지, PDF, 엑셀과 CSV, 워드, 파워포인트, 한글 문서, 텍스트 파일) 및 말풍선 이미지 썸네일(누르면 전체 화면 보기), 에이전트 질문(`AskUserQuestion`, AGY elicitation)에 답하는 선택 카드, `Cmd+K` 빠른 이동(한글 초성 검색 지원), 메시지 되돌리기, 슬래시 명령어(`/spawn`, `/verify`, `/neon`, `/clear`, `/compact`, `/fork`, `/export`)를 제공합니다.

## 사전 요구사항

- **Node.js 22+** (내장 `node:sqlite` 사용)
- **macOS** (`/Applications/Bridge.app` 패키징 및 선택적 macOS Computer Use MCP 용도)
- *(선택)* **Xcode Command Line Tools (`swiftc`)**: macOS Computer Use 헬퍼 빌드용이며, 없으면 빌드 시 자동으로 건너뜁니다.
- 로컬에 설치 및 인증된 CLI 중 1개 이상 (`claude`, `agy`, `codex`). Claude 옆에 Neon을 열려면 `claude`와 `agy`가 모두 있어야 합니다.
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
| `BRIDGE_GROUP_RULES` | 프로젝트 그룹 자동 분류 규칙 (`keyword:GroupName,...`). 그룹 이름은 `Main`, `회사`, `개발`, `학교`, `생활` |
| `BRIDGE_NOTIFY_WEBHOOK_URL` | 승인 및 장시간 작업 완료 알림용 선택 HTTPS 웹훅 |
| `BRIDGE_NOTIFY_WEBHOOK_TOKEN` | 웹훅 Bearer 토큰 |
| `BRIDGE_BUNDLE_ID` | `install:app`과 `build:dmg`용 macOS 번들 ID 오버라이드 |
| `BRIDGE_ENABLE_COMPUTER_USE` | `1`로 설정 시 macOS Computer Use MCP 도구(`computer_*`) 활성화 (기본 비활성) |

## 보안 구조

- HTTP 서버는 `127.0.0.1`과 활성 Tailscale IP에만 바인딩됩니다.
- Bridge 앱이 띄운 서버에서는 앱의 창, 내 폰, 등록한 기기에서만 무언가를 바꿀 수 있습니다. 같은 맥의 다른 브라우저나 프로그램에서는 보기만 되고 승인, 보내기, 설정 변경은 되지 않습니다. 앱 없이 소스로 띄운 서버에서는 Safari나 Chrome처럼 설치된 브라우저로 모두 할 수 있고, 기기 허용과 끊기만 되지 않습니다.
- Tailscale 원격 요청은 `tailscale whois`로 본인 소유 기기인지 확인하고, 등록한 기기만 받습니다. 새 기기에서 열면 번호가 나오고, 맥의 Bridge에 뜬 같은 번호를 허용하면 등록됩니다. 설정 > 기기에서 목록을 보고 끊습니다. 업데이트 전 30일 안에 테일넷에 접속한 iPhone은 그대로 이어집니다. 자세한 내용: [docs/devices.md](docs/devices.md). 화면 없는 맥에 늘 켜 두는 방법: [docs/remote.md](docs/remote.md)
- 디렉터리 탐색 API는 `$HOME` 내부로만 제한됩니다.
- Claude 옆의 Neon과 검증을 맡은 Gemini는 읽기만 합니다. 쓰기와 명령 실행 요청은 거절하고, 내 MCP 서버 없이 시작합니다. 다만 내 계정으로 읽을 수 있는 파일은 묻지 않고 읽습니다.
- 외부 출처 `POST`(`Sec-Fetch-Site: cross-site`)와 허용되지 않은 `Host` 헤더는 `403`으로 차단됩니다.
- 저장소에 API 키나 토큰을 저장하지 않으며, 각 CLI의 기존 로컬 인증을 그대로 사용합니다.
- 웹 페이지나 파일, 다른 세션의 보고에 속은 에이전트가 할 수 있는 일을 좁힙니다. 에이전트가 실행한 프로그램은 승인, 설정, 권한, 봇, 예약을 바꾸지 못하고 사용자 대신 말하지 못합니다. 봇은 자기 대화와 그 아래 세션에만 닿습니다. 밖의 글을 읽은 대화에서 봇이 적으려는 기억과 스킬은 사용자의 확인을 기다립니다. 로컬 파일을 읽은 뒤에는 스킬과 공용 사용자 정보만 기다리고, 봇 자신의 기억은 바로 적힙니다. 답에 든 웹 그림은 링크로 보이고, 열 때만 불러옵니다.
- 막지 못하는 것: 아무 명령이나 실행하도록 허용한 에이전트는 디스크에 있는 Bridge의 파일을 고치거나, 설치된 앱을 띄워 그 앱으로 움직일 수 있습니다. Gemini 세션들은 한 프로세스를 함께 쓰므로 서로 다른 세션인 척할 수 있습니다. `BRIDGE_TRUST_LOCAL=1`은 부른 프로그램을 확인하지 않게 합니다(설치된 앱이 아닌 브라우저를 쓸 때).
- 텔레그램과 슬랙 연결은 처음에 꺼져 있고 밖으로 나가는 연결만 엽니다. 텔레그램은 봇마다 사람 목록이 따로이고, 한 번만 쓰는 링크로 들어옵니다. 목록에 있는 사람에게만 답하고, 단추를 누를 때마다 다시 확인하며, 토큰은 브라우저로 돌려보내지 않고, 비밀값처럼 보이는 글은 가립니다. 회사 그룹의 일은 허용하기 전까지 나가지 않습니다. 주고받은 글은 그 서비스에 저장됩니다.

## 테스트 및 빌드

```bash
npm run typecheck
npm test
npm run build
```

README 스크린샷은 가상의 데모 데이터로 찍습니다. `node scripts/demo-screenshots.mjs`가 임시 DB에 데모 데이터를 넣고, 별도 포트와 가짜 CLI로 격리한 서버를 띄워 `docs/screenshots/`를 다시 만듭니다(먼저 `npm run build:web`, `npm i --no-save playwright-core`).

## 라이선스

[MIT](LICENSE)
