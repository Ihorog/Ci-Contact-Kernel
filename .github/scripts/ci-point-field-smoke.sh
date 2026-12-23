#!/usr/bin/env bash
set -euo pipefail

APK=android/ci-point/app/build/outputs/apk/field/app-field.apk
AAPT="$(find "${ANDROID_HOME}/build-tools" -name aapt -type f | sort | tail -1)"
PACKAGE="$("$AAPT" dump badging "$APK" | sed -n "s/package: name='\([^']*\)'.*/\1/p" | head -1)"
test -n "$PACKAGE"
echo "CI_FIELD_PACKAGE=$PACKAGE"
# No local fixture server or adb reverse is needed for the phone candidate.
test -z "$(adb reverse --list)"
adb shell cmd connectivity airplane-mode enable
adb shell svc wifi disable
trap 'adb shell cmd connectivity airplane-mode disable; adb shell svc wifi enable' EXIT
test "$(adb shell settings get global airplane_mode_on | tr -d '\r')" = 1
adb shell am force-stop ua.cimeika.ci.synthetic || true
adb shell am force-stop ua.cimeika.ci.click17.synthetic || true
adb shell am force-stop ua.cimeika.ci.click17 || true
adb shell am force-stop ua.cimeika.ci || true
adb install -r "$APK"
adb shell pm clear "$PACKAGE"
adb shell appops set "$PACKAGE" SYSTEM_ALERT_WINDOW allow
adb logcat -c
adb shell am start -W -n "$PACKAGE/ua.cimeika.cipoint.CiFieldLauncher"
for _ in $(seq 1 20); do
  SERVICE_DUMP="$(adb shell dumpsys activity services "$PACKAGE")"
  [[ "$SERVICE_DUMP" == *"CiOverlayService"* ]] && break
  sleep 1
done
[[ "$SERVICE_DUMP" == *"CiOverlayService"* ]]
[[ "$(adb logcat -d -s CiPointField:I)" != *"prepared "* ]]
echo "CI_FIELD_LOCAL_NO_FIXTURE=PASS"
adb shell am force-stop "$PACKAGE"
adb logcat -c
adb shell am start -W -n "$PACKAGE/ua.cimeika.cipoint.CiFieldLauncher" --ez ci_test_fixture true
for _ in $(seq 1 20); do
  ID="$(adb logcat -d -s CiPointField:I | sed -n 's/^.*prepared \(ci-op-[a-f0-9-]*\).*$/\1/p' | tail -1)"
  [[ -n "$ID" ]] && break
  sleep 1
done
test -n "$ID"
sleep 1
SIZE="$(adb shell wm size | tail -1 | tr -d '\r' | awk '{print $NF}')"
X="$(( ${SIZE%x*} * 72 / 100 ))"
Y="$(( ${SIZE#*x} * 62 / 100 ))"
adb shell input tap "$X" "$Y"
sleep 1
if adb shell dumpsys activity activities | grep -q CiWebActionActivity; then
  echo "A single tap authorized a local web flow"
  exit 1
fi
[[ "$(adb logcat -d -s CiPointGesture:I)" == *"tap unfold"* ]]
echo "CI_FIELD_TAP_NO_AUTHORIZE=$ID"
sha256sum "$APK"
