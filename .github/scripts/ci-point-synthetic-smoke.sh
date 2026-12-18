#!/usr/bin/env bash
set -euo pipefail

python3 .github/scripts/ci-point-synthetic-replay.py

APK=android/ci-point/app/build/outputs/apk/synthetic/app-synthetic.apk
AAPT="$(find "${ANDROID_HOME}/build-tools" -name aapt -type f | sort | tail -1)"
PACKAGE="$("$AAPT" dump badging "$APK" | sed -n "s/package: name='\([^']*\)'.*/\1/p" | head -1)"
test -n "$PACKAGE"
echo "CI_SYNTHETIC_PACKAGE=$PACKAGE"
ACTIVITY=ua.cimeika.cipoint.MainActivity
CI_SYNTHETIC_DIR="$(mktemp -d)"
export CI_SYNTHETIC_DIR
python3 .github/scripts/ci-point-synthetic-executor.py >"$CI_SYNTHETIC_DIR/server.log" 2>&1 &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null || true; adb reverse --remove tcp:18791 || true; rm -rf "$CI_SYNTHETIC_DIR"' EXIT

adb reverse tcp:18791 tcp:18791
adb shell am force-stop ua.cimeika.ci
adb shell am force-stop ua.cimeika.ci.click17
adb install -r "$APK"
adb shell pm clear "$PACKAGE"
adb shell pm grant "$PACKAGE" android.permission.RECORD_AUDIO
adb shell pm grant "$PACKAGE" android.permission.POST_NOTIFICATIONS
adb shell appops set "$PACKAGE" SYSTEM_ALERT_WINDOW allow
adb logcat -c
adb shell am start -W -n "$PACKAGE/$ACTIVITY"
sleep 3
adb shell input keyevent KEYCODE_HOME
sleep 2
SIZE="$(adb shell wm size | tail -1 | tr -d '\r' | awk '{print $NF}')"
WIDTH="${SIZE%x*}"
HEIGHT="${SIZE#*x}"
X="$((WIDTH * 72 / 100))"
Y="$((HEIGHT * 62 / 100))"

# A point swipe is now local only, not a context or approval request.
adb shell input swipe "$X" "$Y" "$X" "$((Y + HEIGHT / 8))" 200
sleep 1
[[ "$(adb logcat -d -s CiPointGesture:I)" == *"screen_scroll up"* ]]
test ! -e "$CI_SYNTHETIC_DIR/signal.json"
test ! -e "$CI_SYNTHETIC_DIR/receipt.json"
# The pre-existing circular context gesture is an explicit request in this
# isolated synthetic build. Preserve the prepared-card/no-authorization test.
DENSITY="$(adb shell wm density | tr -d '\r' | awk 'END {print $NF}')"
R="$((30 * DENSITY / 160))"
Q="$((21 * DENSITY / 160))"
adb shell "input motionevent DOWN $((X+R)) $Y; input motionevent MOVE $((X+Q)) $((Y+Q)); input motionevent MOVE $X $((Y+R)); input motionevent MOVE $((X-Q)) $((Y+Q)); input motionevent MOVE $((X-R)) $Y; input motionevent MOVE $((X-Q)) $((Y-Q)); input motionevent MOVE $X $((Y-R)); input motionevent MOVE $((X+Q)) $((Y-Q)); input motionevent MOVE $((X+R)) $Y; input motionevent UP $((X+R)) $Y"
for _ in $(seq 1 30); do
  LOG="$(adb logcat -d -s CiPointSynthetic:I)"
  [[ "$LOG" == *"prepared"* ]] && break
  sleep 1
done
[[ "$LOG" == *"prepared"* ]]
test ! -e "$CI_SYNTHETIC_DIR/receipt.json"
[[ "$(adb logcat -d -s CiPointSynthetic:I)" != *"dispatch "* ]]

# One tap does not authorize an unverified local card.
adb shell input tap "$X" "$Y"
sleep 1
test ! -e "$CI_SYNTHETIC_DIR/receipt.json"
[[ "$(adb logcat -d -s CiPointSynthetic:I)" != *"dispatch "* ]]

# Hold starts a conversation and does not authorize.
adb shell input swipe "$X" "$Y" "$X" "$Y" 800
# Dismiss the typed conversation on emulators with no recognition service.
sleep 1
if [[ "$(adb logcat -d -s CiPointGesture:I)" == *"typed entry"* ]]; then
  adb shell input keyevent KEYCODE_BACK
  sleep 1
fi
sleep 1
[[ "$(adb logcat -d -s CiPointGesture:I)" == *"hold conversation"* ]]
test ! -e "$CI_SYNTHETIC_DIR/receipt.json"
[[ "$(adb logcat -d -s CiPointSynthetic:I)" != *"dispatch "* ]]

# Two taps show or hide the clock.
adb shell input tap "$X" "$Y"
sleep 0.2
adb shell input tap "$X" "$Y"
sleep 1
[[ "$(adb logcat -d -s CiPointSynthetic:I)" == *"clock-visible false"* ]]
adb shell input tap "$X" "$Y"
sleep 0.2
adb shell input tap "$X" "$Y"
sleep 1
[[ "$(adb logcat -d -s CiPointSynthetic:I)" == *"clock-visible true"* ]]
test ! -e "$CI_SYNTHETIC_DIR/receipt.json"
test -s "$CI_SYNTHETIC_DIR/signal.json"
echo "CI_SYNTHETIC_SIGNAL=PASS"
echo "CI_SYNTHETIC_PREPARED=PASS"
echo "CI_SYNTHETIC_HOLD_NO_DISPATCH=PASS"
echo "CI_SYNTHETIC_TAP_NO_AUTHORIZE=PASS"
echo "CI_SYNTHETIC_CLOCK=PASS"
