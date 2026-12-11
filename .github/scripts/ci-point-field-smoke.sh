#!/usr/bin/env bash
set -euo pipefail

APK=android/ci-point/app/build/outputs/apk/field/app-field.apk
PACKAGE=ua.cimeika.ci.click17.field
# No local fixture server or adb reverse is needed for the phone candidate.
test -z "$(adb reverse --list)"
adb shell cmd connectivity airplane-mode enable
adb shell svc wifi disable
trap 'adb shell cmd connectivity airplane-mode disable; adb shell svc wifi enable' EXIT
test "$(adb shell settings get global airplane_mode_on | tr -d '\r')" = 1
adb shell am force-stop ua.cimeika.ci.click17.synthetic
adb shell am force-stop ua.cimeika.ci.click17
adb shell am force-stop ua.cimeika.ci
adb install -r "$APK"
adb shell pm clear "$PACKAGE"
adb shell appops set "$PACKAGE" SYSTEM_ALERT_WINDOW allow
adb logcat -c
adb shell am start -W -n "$PACKAGE/ua.cimeika.cipoint.CiFieldLauncher"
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
python3 .github/scripts/ci-point-web-select.py Четвертий
for _ in $(seq 1 20); do
  LOG="$(adb logcat -d -s CiPointSynthetic:I)"
  [[ "$LOG" == *"web-visible $ID Четвертий"* ]] && break
  sleep 1
done
[[ "$(grep -Fc "web-visible $ID Четвертий" <<< "$LOG")" == 1 ]]
echo "CI_FIELD_OFFLINE_RETURN=$ID Четвертий"
sha256sum "$APK"
