#!/bin/zsh
# testflight.sh archive  : 보관본만 만든다. 푸시 권한이 든 프로파일이 없으면 애플 계정에서 받는다.
# testflight.sh upload   : 마지막 보관본을 TestFlight에 올린다(내부 시험만 되는 빌드).
#   먼저 App Store Connect에 앱(com.twkk0.bridge.phone)이 있어야 한다: docs/ios-app.md
# 빌드 번호는 시각(YYMMDDHHmm), 버전은 project.yml의 MARKETING_VERSION이다.
set -eu
ios=${0:A:h:h}; out=$ios/build.noindex/release; mkdir -p $out
case ${1:-} in
archive)
  pgrep -x xcodebuild >/dev/null && { echo "다른 빌드가 돌고 있습니다" >&2; exit 1; }
  cd $ios; xcodegen generate >/dev/null
  [[ -d $out/Bridge.xcarchive ]] && mv $out/Bridge.xcarchive $out/Bridge-$(date +%s).xcarchive
  xcodebuild -scmProvider system -project BridgePhone.xcodeproj -scheme BridgePhone -configuration Release -destination generic/platform=iOS \
    -derivedDataPath $ios/build.noindex -archivePath $out/Bridge.xcarchive -allowProvisioningUpdates CURRENT_PROJECT_VERSION=$(date +%y%m%d%H%M) archive >$out/archive.log 2>&1 || { grep error: $out/archive.log >&2; exit 1; }
  plutil -extract ApplicationProperties xml1 -o - $out/Bridge.xcarchive/Info.plist | grep -A1 -E "Version|Identifier" ;;
upload)
  xcodebuild -scmProvider system -exportArchive -archivePath $out/Bridge.xcarchive -exportOptionsPlist $ios/scripts/ExportOptions.plist \
    -exportPath $out/export -allowProvisioningUpdates >$out/export.log 2>&1 || { grep error: $out/export.log >&2; exit 1; }
  grep -E "EXPORT|Upload" $out/export.log ;;
*) sed -n '2,5s/^# //p' $0; exit 2 ;;
esac
