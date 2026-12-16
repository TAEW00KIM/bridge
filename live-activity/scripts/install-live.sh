#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="${0:A:h}"
LIVE_DIR="${SCRIPT_DIR:h}"
BUILD_DIR="$LIVE_DIR/build"
TARGET_DIR="$HOME/Applications"
TARGET_APP="$TARGET_DIR/BridgeLive.app"
AGENT_LABEL="com.twkk0.bridgelive"
AGENT_PLIST="$HOME/Library/LaunchAgents/${AGENT_LABEL}.plist"
LOG_DIR="$HOME/Library/Logs/Bridge"
UID_NUM="$(id -u)"

if ! command -v xcodegen >/dev/null 2>&1; then
  echo "[install-live] xcodegen이 필요합니다 (brew install xcodegen)" >&2
  exit 1
fi

TEAM_ID="${BRIDGE_LIVE_TEAM:-}"
if [[ -z "$TEAM_ID" ]]; then
  TEAM_ID=$(security find-identity -v -p codesigning 2>/dev/null \
    | sed -n 's/.*Developer ID Application:.*(\([A-Z0-9]\{10\}\)).*/\1/p' | head -n 1)
fi
if [[ -z "$TEAM_ID" ]]; then
  TEAM_ID=$(security find-identity -v -p codesigning 2>/dev/null \
    | sed -n 's/.*Apple Development:.*(\([A-Z0-9]\{10\}\)).*/\1/p' | head -n 1)
fi
if [[ -z "$TEAM_ID" ]]; then
  echo "[install-live] 코드 서명 팀 ID를 찾지 못했습니다. BRIDGE_LIVE_TEAM=<TEAM_ID>로 지정해 주세요." >&2
  exit 1
fi

echo "[install-live] Generating BridgeLive.xcodeproj (team=$TEAM_ID)..."
(cd "$LIVE_DIR" && xcodegen generate)

echo "[install-live] Building Release BridgeLive.app..."
xcodebuild \
  -project "$LIVE_DIR/BridgeLive.xcodeproj" \
  -scheme BridgeLive \
  -configuration Release \
  -destination "platform=macOS" \
  -derivedDataPath "$BUILD_DIR" \
  -scmProvider system \
  -allowProvisioningUpdates \
  DEVELOPMENT_TEAM="$TEAM_ID" \
  build

BUILT_APP="$BUILD_DIR/Build/Products/Release/BridgeLive.app"
if [[ ! -d "$BUILT_APP" ]]; then
  echo "[install-live] 빌드 산출물을 찾을 수 없습니다: $BUILT_APP" >&2
  exit 1
fi

echo "[install-live] Stopping running BridgeLive and LaunchAgent..."
launchctl bootout "gui/${UID_NUM}/${AGENT_LABEL}" 2>/dev/null || true
pkill -x BridgeLiveWidget 2>/dev/null || true
pkill -x BridgeLive 2>/dev/null || true
sleep 1

mkdir -p "$TARGET_DIR" "$LOG_DIR"
if [[ -d "$TARGET_APP" ]]; then
  BACKUP_APP="${TARGET_APP}.bak-$(date +%Y%m%d-%H%M%S)"
  mv "$TARGET_APP" "$BACKUP_APP"
  echo "[install-live] Existing app backed up to $BACKUP_APP"
fi

cp -R "$BUILT_APP" "$TARGET_APP"
/System/Library/Frameworks/CoreServices.framework/Versions/Current/Frameworks/LaunchServices.framework/Versions/Current/Support/lsregister -f -R -trusted "$TARGET_APP"
# Kill any widget extension respawned by chronod from the old bundle during copy
pkill -x BridgeLiveWidget 2>/dev/null || true

cat > "$AGENT_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/open</string>
    <string>-g</string>
    <string>-W</string>
    <string>${TARGET_APP}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>Crashed</key>
    <true/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/live-activity.stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/live-activity.stderr.log</string>
</dict>
</plist>
PLIST

launchctl bootstrap "gui/${UID_NUM}" "$AGENT_PLIST"
launchctl kickstart -k "gui/${UID_NUM}/${AGENT_LABEL}"
echo "[install-live] Installed and started: $TARGET_APP"
echo "[install-live] Log: $LOG_DIR/live-activity.log"
