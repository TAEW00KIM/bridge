# 화면 없는 맥에서 Bridge를 늘 켜 두기

늘 켜 둔 맥에 Bridge 서버만 띄우고, 맥북과 휴대폰에서 Tailscale로 엽니다. 재부팅하면 화면 로그인 없이 스스로 켜집니다.

한 맥에 계정이 둘이면 서버도 계정마다 하나씩 띄웁니다. 포트, 자료 폴더, 등록한 기기는 서로 섞이지 않습니다.

## 준비

- 서버를 돌릴 계정. 관리자가 아닌 일반 계정을 권합니다.
- 관리자 계정. 설치, 기기 허용, 지우기에만 씁니다.
- Tailscale 로그인, Node 22.13 이상, git, Claude Code 같은 CLI

## 1. 서버를 돌릴 계정에서

저장소는 서버마다 따로 받습니다. 폴더 이름에는 영문, 숫자, 빈칸, `.`, `_`, `-`만 씁니다.

```bash
git clone <저장소 주소> ~/bridge
cd ~/bridge
npm ci
npm run build
```

CLI 토큰을 파일로 줄 때는 자료 폴더의 `server.env`에 `이름=값`으로 한 줄씩 적고, 본인만 읽게 합니다.

```bash
mkdir -p ~/bridge-data
touch ~/bridge-data/server.env
chmod 600 ~/bridge-data/server.env
```

## 2. 관리자 계정에서 설치

에이전트가 저장소를 고칠 수 있게 되기 전, 막 받은 상태에서 설치합니다.

```bash
sudo sh /Users/<계정>/bridge/scripts/server/bridge install work \
  --user <계정> --port 4173 \
  --app /Users/<계정>/bridge --data /Users/<계정>/bridge-data --https
```

- `work`는 서버 이름입니다. 두 번째 서버는 이름, 폴더, 포트를 다르게 합니다. https가 다음 번호의 포트를 쓰므로 포트는 둘 이상 띄웁니다(예: 4173과 4183).
- `--https`는 홈 화면 앱과 푸시에 필요합니다. 인증서를 받으면 맥의 이름이 공개 인증서 기록에 남습니다.
- 맥을 태그로 Tailscale에 넣었다면 `--owner <Tailscale 로그인>`을 붙입니다.
- 자료 폴더가 암호가 따로 있는 볼륨에 있으면, 재부팅한 뒤 그 볼륨을 열 때까지 서버가 기다립니다.

설치한 뒤에는 저장소의 스크립트를 `sudo`로 부르지 않습니다. 관리자만 고칠 수 있는 `/Library/BridgeServer/bridge`를 씁니다.

## 3. 기기 등록

1. 맥북이나 휴대폰에서 `https://<맥 이름>.<tailnet>.ts.net:4174`를 엽니다. 번호와 실행할 명령이 나옵니다.
2. 그 맥의 관리자 계정에서 실행합니다. ssh로 들어가도 됩니다.

```bash
sudo /Library/BridgeServer/bridge allow work 123456
```

에이전트는 서버와 같은 계정으로 돌기 때문에, 관리자 비밀번호가 있어야만 기기를 허용할 수 있습니다. 서버 계정에는 `sudo` 권한을 주지 않습니다.

## 4. 맥 앱에서 보기

1. 이 맥의 Bridge에서 설정, 기기, "다른 맥 추가"의 찾기를 누르고 나온 맥을 추가합니다. 나오지 않으면 `https://<맥 이름>.<tailnet>.ts.net:4174`를 직접 넣습니다.
2. 왼쪽 위 이름을 눌러 그 맥을 고릅니다. 처음에는 번호가 나오고, 3번처럼 그 맥에서 허용하면 열립니다.
3. 다음부터는 왼쪽 위 이름이나 메뉴 막대의 "맥"(⌥⌘1, ⌥⌘2)으로 오갑니다. 맥마다 창이 하나씩 열리고, 앱을 다시 켜도 그대로 열립니다.

- 다른 맥에 승인을 보내거나 권한과 설정을 바꿀 때는 Touch ID를 묻습니다.
- 휴대폰에서는 맥마다 홈 화면에 따로 추가합니다. "이 맥의 이름"을 정해 두면 아이콘 이름으로 나옵니다.

## 평소에 쓰는 명령

| 할 일 | 계정 | 명령 |
|---|---|---|
| 상태 | 아무나 | `/Library/BridgeServer/bridge list` |
| 업데이트 | 서버 계정 | `/Library/BridgeServer/bridge update work` |
| 다시 시작 | 서버 계정 | `/Library/BridgeServer/bridge restart work` |
| 로그 | 서버 계정 | `/Library/BridgeServer/bridge logs work` |
| 등록한 기기 | 서버 계정 | `/Library/BridgeServer/bridge devices work` |
| 기기 끊기 | 관리자 | `sudo /Library/BridgeServer/bridge remove work <기기>` |
| 지우기 | 관리자 | `sudo /Library/BridgeServer/bridge uninstall work` |

- 업데이트는 새 버전을 옆에 만들어 두고, 도는 세션이 끝나면 바꿔 끼웁니다. 새 버전이 뜨지 않으면 앞 버전을 돌려놓습니다.
- 도는 세션이 길어 기다리기 어려우면 `bridge update work --pause`로 올립니다. 세션마다 하던 명령까지만 마치고 멈춘 뒤 새 버전에서 이어 갑니다.
- `bridge` 명령 자체가 바뀐 버전으로 올릴 때는 내용을 확인하고 2번의 설치 명령을 다시 실행합니다.
- 지워도 자료 폴더는 남고, 위치를 알려 줍니다.

## 막지 못하는 것

- 관리자 권한을 가진 사람과 프로그램은 두 서버를 모두 볼 수 있습니다.
- 서버 계정에서 아무 명령이나 실행할 수 있는 에이전트는 그 서버의 자료와 코드를 고칠 수 있습니다. 다른 계정의 서버에는 닿지 못합니다.
- 관리자 계정에서 에이전트를 돌리면 위의 구별이 약해집니다.
