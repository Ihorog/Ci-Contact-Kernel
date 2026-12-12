#!/usr/bin/env bash
set -euo pipefail

APK="${CI_POINT_APK:-android/ci-point/app/build/outputs/apk/release/app-release.apk}"
PACKAGE="ua.cimeika.ci"
ACTIVITY="ua.cimeika.cipoint.MainActivity"
EXPECTED_VERSION="${CI_POINT_VERSION:-0.9.0}"

test -f "$APK"
adb install -r "$APK"
if adb shell pm path ua.cimeika.ci.click17 | grep -q '^package:'; then
  PACKAGE="ua.cimeika.ci.click17"
fi
echo "CI_POINT_PACKAGE=$PACKAGE"
adb shell pm grant "$PACKAGE" android.permission.RECORD_AUDIO
adb shell pm grant "$PACKAGE" android.permission.POST_NOTIFICATIONS
adb shell appops set "$PACKAGE" SYSTEM_ALERT_WINDOW allow
adb logcat -c

adb shell am start -W -n "$PACKAGE/$ACTIVITY"

PACKAGE_DUMP="$(adb shell dumpsys package "$PACKAGE")"
[[ "$PACKAGE_DUMP" == *"versionName=$EXPECTED_VERSION"* ]]
if [[ "$PACKAGE_DUMP" == *"DEBUGGABLE"* ]]; then
  echo "Ci Point hardened build is unexpectedly debuggable"
  exit 1
fi

SERVICE_READY=0
for _ in $(seq 1 20); do
  SERVICE_DUMP="$(adb shell dumpsys activity services "$PACKAGE")"
  if [[ "$SERVICE_DUMP" == *"CiOverlayService"* ]]; then
    SERVICE_READY=1
    break
  fi
  sleep 1
done
if [[ "$SERVICE_READY" -ne 1 ]]; then
  echo "CiOverlayService did not become ready"
  exit 1
fi

PID="$(adb shell pidof "$PACKAGE" | tr -d '\r\n')"
test -n "$PID"

adb shell input keyevent KEYCODE_HOME
sleep 2
SERVICE_DUMP="$(adb shell dumpsys activity services "$PACKAGE")"
[[ "$SERVICE_DUMP" == *"CiOverlayService"* ]]

# Fresh install uses the default 72% / 62% anchor. Exercise the real touch listener.
SIZE="$(adb shell wm size | tail -1 | tr -d '\r' | awk '{print $NF}')"
WIDTH="${SIZE%x*}"
HEIGHT="${SIZE#*x}"
X="$((WIDTH * 72 / 100))"
Y="$((HEIGHT * 62 / 100))"
DENSITY="$(adb shell wm density | tr -d '\r' | awk 'END {print $NF}')"
SHORT_PX="$((16 * DENSITY / 160))"
SWIPE_PX="$((96 * DENSITY / 160))"

adb shell input tap "$X" "$Y"
GESTURE_LOG=""
for _ in $(seq 1 30); do
  GESTURE_LOG="$(adb logcat -d -s CiPointGesture:I)"
  [[ "$(grep -c 'tap unfold' <<< "$GESTURE_LOG")" == 1 ]] && break
  sleep 1
done
[[ "$(grep -c 'tap unfold' <<< "$GESTURE_LOG")" == 1 ]] || {
  echo "One tap must not authorize when nothing is verified"
  printf '%s\n' "$GESTURE_LOG"
  exit 1
}
echo "CI_POINT_SINGLE_TAP=PASS"

# A move inside the old tap/swipe gap is a tap, not a dropped gesture.
adb shell input swipe "$X" "$Y" "$((X + SHORT_PX))" "$Y" 160
for _ in $(seq 1 30); do
  GESTURE_LOG="$(adb logcat -d -s CiPointGesture:I)"
  [[ "$(grep -c 'tap fold' <<< "$GESTURE_LOG")" == 1 ]] && break
  sleep 1
done
[[ "$(grep -c 'tap fold' <<< "$GESTURE_LOG")" == 1 ]] || {
  echo "Short move was dropped instead of registering as a tap"
  printf '%s\n' "$GESTURE_LOG"
  exit 1
}
echo "CI_POINT_GESTURE_DEAD_ZONE=PASS"

adb shell input tap "$X" "$Y"
sleep 0.2
adb shell input tap "$X" "$Y"
sleep 1
adb shell input tap "$X" "$Y"
sleep 0.2
adb shell input tap "$X" "$Y"
sleep 0.2
adb shell input tap "$X" "$Y"
sleep 1
adb shell input keyevent KEYCODE_HOME
sleep 1

adb shell input swipe "$X" "$Y" "$((X - SWIPE_PX))" "$Y" 180
adb shell input swipe "$X" "$Y" "$X" "$((Y - SWIPE_PX))" 180
adb shell input swipe "$X" "$Y" "$((X + SWIPE_PX))" "$Y" 180
adb shell input swipe "$X" "$Y" "$X" "$Y" 800
# Dismiss the typed conversation on emulators with no recognition service.
sleep 1
if [[ "$(adb logcat -d -s CiPointGesture:I)" == *"typed entry"* ]]; then
  adb shell input keyevent KEYCODE_BACK
  sleep 1
fi
adb shell input swipe "$X" "$Y" "$X" "$((Y + SWIPE_PX))" 180
adb shell input motionevent DOWN "$X" "$Y"
sleep 1
adb shell input motionevent MOVE 8 "$Y"
adb shell input motionevent UP 8 "$Y"

GESTURE_LOG=""
for _ in $(seq 1 20); do
  GESTURE_LOG="$(adb logcat -d -s CiPointGesture:I)"
  if [[ "$GESTURE_LOG" == *"swipe left context_parts"* \
     && "$GESTURE_LOG" == *"swipe up context_established"* \
     && "$GESTURE_LOG" == *"swipe down context_potential"* \
     && "$GESTURE_LOG" == *"swipe right context_next"* \
     && "$GESTURE_LOG" == *"hold conversation"* \
     && "$GESTURE_LOG" == *"tap clock"* \
     && "$GESTURE_LOG" == *"tap cimeika"* \
     && "$GESTURE_LOG" == *"drag left"* ]]; then
    break
  fi
  sleep 1
done
for expected in \
  "swipe left context_parts" \
  "swipe up context_established" \
  "swipe down context_potential" \
  "swipe right context_next" \
  "hold conversation" \
  "tap clock" \
  "tap cimeika" \
  "drag left"
do
  if [[ "$GESTURE_LOG" != *"$expected"* ]]; then
    echo "Missing gesture trace: $expected"
    printf '%s\n' "$GESTURE_LOG"
    exit 1
  fi
  echo "CI_POINT_GESTURE_OK $expected"
done

adb shell am start -W -a android.settings.SETTINGS
sleep 2
ACTIVITY_DUMP="$(adb shell dumpsys activity activities)"
if [[ "$ACTIVITY_DUMP" != *"com.android.settings"* ]]; then
  echo "Settings did not become foreground"
  exit 1
fi

SERVICE_DUMP="$(adb shell dumpsys activity services "$PACKAGE")"
[[ "$SERVICE_DUMP" == *"CiOverlayService"* ]]
PID="$(adb shell pidof "$PACKAGE" | tr -d '\r\n')"
test -n "$PID"

LOGS="$(adb logcat -d -v brief)"
CRASH_BLOCK="$(printf '%s\n' "$LOGS" | grep -A12 'FATAL EXCEPTION' || true)"
if [[ "$CRASH_BLOCK" == *"Process: $PACKAGE"* ]]; then
  echo "Ci-Point crash detected"
  printf '%s\n' "$CRASH_BLOCK"
  exit 1
fi

echo "CI_POINT_ANDROID_SMOKE=PASS"
echo "CI_POINT_VERSION=$EXPECTED_VERSION"
echo "CI_POINT_APK=$APK"
echo "CI_POINT_PID=$PID"
