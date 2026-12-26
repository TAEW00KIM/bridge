# 진행 상황

## 2026-12-24

네 가지가 새로 들어갔습니다. 쓰는 법은 [README](README.ko.md), 다른 맥 연결은 [docs/remote.md](docs/remote.md)와 [docs/devices.md](docs/devices.md)에 있습니다.

### 맥 앱에서 다른 맥 보기

- 왼쪽 위 이름을 누르거나 메뉴 막대의 "맥"(⌥⌘1부터)에서 고릅니다. 맥마다 창이 따로 열립니다.
- 화면은 그 맥의 서버가 내주므로 두 맥의 버전이 달라도 어긋나지 않습니다. 설정 > 기기에 버전 차이가 나옵니다.
- 등록 열쇠는 키체인으로 봉해 둡니다. 승인 허용, 권한 모드, 설정, 봇 권한 변경은 Touch ID를 지난 뒤에만 나갑니다.
- 코드: `electron/macs.cjs`, `electron/main.cjs`, `src/components/Macs.tsx`. 전체 흐름 시험: `npm run build && npx tsx scripts/try-macs.ts`

### 끊긴 작업 이어 하기

- 도구가 시작되고 끝날 때마다 적어 두고, 끊긴 순간 무엇을 하던 중이었는지로 정합니다. 명령 사이에서 끊겼으면 저절로 잇고, 명령 도중이거나 승인을 기다리던 중이면 사용자가 고릅니다.
- 고를 때까지 하위 세션 보고, 다른 세션의 메시지, 예약은 기다립니다. 사용자가 직접 쓴 메시지만 먼저 갑니다.
- 연달아 두 번까지만 저절로 잇습니다. 6시간이 지났거나 한도가 6시간 넘게 남았으면 묻습니다.
- 코드: `server/resume.ts`, `server/orchestrator.ts`, `src/components/CutLine.tsx`. 시험: `server/resume.test.ts`

### 곁가지 질문

- `/btw 질문`으로 묻습니다. Claude는 CLI의 `side_question` 요청을, Gemini(agy)는 대화를 갈라 답만 받고 닫는 방식을 씁니다. Codex는 되지 않습니다.
- `side_question`은 CLI 문서에 없는 요청입니다. CLI를 올린 뒤 `node scripts/check-cli-compat.mjs`로 남아 있는지 봅니다.
- 코드: `server/aside.ts`, `src/components/Aside.tsx`. 시험: `server/aside.test.ts`

### 세션이 스스로 걸어 둔 예약

- Claude 세션이 `CronCreate`로 건 예약은 CLI 프로세스 안에만 있고, Bridge는 할 일 없는 프로세스를 20분 뒤나 프로세스가 많을 때 닫습니다. 그래서 닫힌 뒤의 예약이 울리지 않았습니다.
- 이제 턴이 끝날 때 CLI에 예약 목록을 물어 적어 두고, 예약 90초 전에 프로세스만 다시 엽니다. 메시지는 보내지 않습니다. `--resume`으로 예약을 되찾은 CLI가 제시각에 스스로 시작하므로 두 번 울리지 않습니다.
- 멈춘 세션, 보관한 세션, 승인을 기다리는 세션, 끊긴 작업을 고르기 전인 세션은 열지 않습니다. 권한 모드와 모델은 세션의 것 그대로입니다.
- 시각이 지난 예약은 나중에 실행하지 않습니다. 대화에 이유와 함께 한 줄로 남기고 알림을 보내며, 다음 메시지 때 에이전트에게도 알립니다. 반복 예약은 다음 시각부터 이어집니다.
- `ScheduleWakeup`은 새 프로세스에서 되살아나지 않아, 울릴 때까지(길어야 1시간) 프로세스를 닫지 않습니다. 앱을 다시 켜면 놓친 것으로 알립니다.
- 예약 목록은 CLI 문서에 없는 `initialize` 응답의 `session_cron_list`에서 읽습니다. CLI를 올린 뒤 `node scripts/check-cli-compat.mjs`로 봅니다.
- 이 버전으로 바꾸기 전에 건 예약은 그 세션이 한 번 답한 뒤부터 압니다.
- 코드: `server/session-crons.ts`, `server/adapters/claude.ts`, `server/orchestrator.ts`. 시험: `server/session-crons.test.ts`, `server/session-crons-live.test.ts`

### 아이폰 앱을 만들며 나온 서버 결함

- 폴더를 뺄 때 세션 워크트리에 남은 변경이 있으면 409(`worktree_dirty`)로 묻고 `?force=1`일 때만 지웁니다. 세션을 멈추기 전에 한 번, 멈춘 뒤에 한 번 봅니다. 그래서 멈추는 동안 변경이 생겼으면 409인데 하던 일은 멈춰 있을 수 있습니다. 지우는 동안 온 메시지는 대기열에 두고, 같은 것을 또 지우려 하면 `code` 없는 409를 줍니다. git이 답하지 못하면 변경이 없다고 보지 않고 `unchecked`로 알립니다. 세션 지우기도 같습니다. 워크트리 병합은 워크트리나 메인 저장소의 상태를 읽지 못하면 하지 않습니다.
- 8MB를 넘는 변경은 앞부분과 `truncated`로 보입니다.
- 파일 찾기는 한글 이름을 NFC와 NFD에 상관없이 찾습니다.
- 붙인 파일의 원래 이름은 `uploads` 표에 적고 파일과 함께 7일 뒤 지웁니다. 대화에는 그 이름이 남습니다. 형식을 바꿔 저장한 사진은 저장된 확장자로 보입니다.
- 곁가지 질문은 연결이 끊기면 서버에서도 끝납니다. Claude CLI에는 취소를 알리지 않고 늦게 온 답을 버립니다.
- `/api/board`의 `lastPromptSource`는 `user`, `session`, `slack`, `telegram` 가운데 하나이고, `lastPromptThreadId`는 보낸 세션입니다.
- 지우는 동안에는 그 세션에서 병합, 압축, 다시 시도, 넘기기, 카드 누르기를 받지 않습니다.
- 설정의 기본 모델이 맥 창의 새 세션, 봇 만들기, 입력창의 검증 모델에도 걸립니다(`src/utils/startModel.ts`). `/api/providers`의 `defaultModel`은 전처럼 "자동일 때의 값"입니다. Claude에는 "자동"이 없어, Claude가 검증을 맡는 기본 페어도 설정의 모델을 씁니다(전에는 늘 Sonnet).
- 시험: `server/git.test.ts`, `server/phone-app.test.ts`, `server/run-safety.test.ts`, `server/aside.test.ts`

### 실제 환경에서 아직 확인하지 못한 것

- 맥 두 대 사이의 연결, 실제 Touch ID 창과 키체인, 실제 아이폰
- 실제 네트워크 끊김과 사용량 한도, 도는 세션이 있는 앱을 `--pause`로 교체하기
- Codex 세션 이어 하기
- 맥이 실제로 잠들었다 깬 뒤의 세션 예약(시계를 바꾼 시험과 취소 동작만 확인), 대화가 아주 긴 세션을 90초 안에 여는지

### 보류

- 맥 앱의 Electron fuse와 hardened runtime 설정. 같은 맥에서 아무 명령이나 실행할 수 있는 프로그램은 앱 자체를 바꿀 수 있습니다.
- agy 설정에서 묻지 않고 허용한 MCP 도구는 곁가지 질문에서 미리 막지 못하고, 부르는 즉시 취소합니다.

### 되돌리기

합치기 전 자리에 태그가 있습니다: `before-choose-mac-20261223`, `before-resume-runs-20261223`, `before-side-question-20261223`, `before-session-crons-20261224`. 새로 생긴 표(`run_progress`, `interruptions`, `session_crons`, `uploads`)는 이전 버전이 읽지 않으므로 그대로 두어도 됩니다.
