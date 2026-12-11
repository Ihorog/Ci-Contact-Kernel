#!/usr/bin/env bash
set -euo pipefail

APK=android/ci-point/app/build/outputs/apk/synthetic/app-synthetic.apk
PACKAGE=ua.cimeika.ci.click17.synthetic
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

# Materialize the prepared card, then hold: a hold must not execute it.
adb shell input swipe "$X" "$Y" "$X" "$((Y + HEIGHT / 8))" 200
for _ in $(seq 1 30); do
  LOG="$(adb logcat -d -s CiPointSynthetic:I)"
  [[ "$LOG" == *"prepared"* ]] && break
  sleep 1
done
[[ "$LOG" == *"prepared"* ]]
adb shell input swipe "$X" "$Y" "$X" "$Y" 800
sleep 2
test ! -e "$CI_SYNTHETIC_DIR/receipt.json"
[[ "$(adb logcat -d -s CiPointSynthetic:I)" != *"dispatch "* ]]

# Restore the prepared card after move mode, then use one short tap.
adb shell input swipe "$X" "$Y" "$X" "$((Y + HEIGHT / 8))" 200
for _ in $(seq 1 30); do
  LOG="$(adb logcat -d -s CiPointSynthetic:I)"
  [[ "$(grep -c prepared <<< "$LOG")" -ge 2 ]] && break
  sleep 1
done
[[ "$(grep -c prepared <<< "$LOG")" -ge 2 ]]
adb shell input tap "$X" "$Y"
for _ in $(seq 1 30); do
  LOG="$(adb logcat -d -s CiPointSynthetic:I)"
  if [[ -f "$CI_SYNTHETIC_DIR/receipt.json" && "$LOG" == *"visible ci-op-"* ]]; then break; fi
  sleep 1
done
python3 - <<'PY'
import json, os
from pathlib import Path

directory = Path(os.environ["CI_SYNTHETIC_DIR"])
receipt = json.loads((directory / "receipt.json").read_text())
assert receipt["operation_id"].startswith("ci-op-"), receipt
assert receipt["source"] == "synthetic-local-executor" and receipt["verified"] is True, receipt
assert receipt["reads"] == 1 and receipt["name"] == "ci-test.mp3", receipt
assert receipt["bytes"] == (directory / "ci-test.mp3").stat().st_size == 16, receipt
print("CI_SYNTHETIC_EXECUTOR_RECEIPT=" + json.dumps(receipt))
PY
OPERATION_ID="$(python3 -c 'import json,os; print(json.load(open(os.path.join(os.environ["CI_SYNTHETIC_DIR"], "receipt.json")))["operation_id"])')"
[[ "$(grep -c "dispatch $OPERATION_ID" <<< "$LOG")" == 1 ]]
[[ "$(grep -c 'dispatch ci-op-' <<< "$LOG")" == 1 ]]
[[ "$(grep -c "visible $OPERATION_ID" <<< "$LOG")" == 1 ]]
echo "CI_SYNTHETIC_PREPARED=PASS"
echo "CI_SYNTHETIC_HOLD_NO_DISPATCH=PASS"
echo "CI_SYNTHETIC_DISPATCH=$OPERATION_ID"
echo "CI_SYNTHETIC_VISIBLE=$OPERATION_ID"
echo "CI_SYNTHETIC_TOUCH_RESULT=PASS"

# A four-item result opens the full-screen page. Choose the fourth item and
# match the actual Android overlay text to the executor's original operation.
touch "$CI_SYNTHETIC_DIR/web-mode"
adb shell am force-stop "$PACKAGE"
adb shell am start -W -n "$PACKAGE/$ACTIVITY"
sleep 3
adb shell input keyevent KEYCODE_HOME
sleep 1
adb shell input swipe "$X" "$Y" "$X" "$((Y + HEIGHT / 8))" 200
sleep 2
adb shell input tap "$X" "$Y"
for _ in $(seq 1 25); do
  if adb shell dumpsys activity activities | grep -F CiWebActionActivity > /dev/null; then break; fi
  sleep 1
done
adb shell dumpsys activity activities | grep -F CiWebActionActivity > /dev/null
# Leave the web activity and reopen it from the same floating point.
adb shell input keyevent KEYCODE_HOME
sleep 1
adb shell input tap "$X" "$Y"
for _ in $(seq 1 25); do
  adb shell uiautomator dump /sdcard/window.xml >/dev/null 2>&1 || continue
  adb exec-out cat /sdcard/window.xml > "$CI_SYNTHETIC_DIR/window.xml"
  if POINT="$(python3 - "$CI_SYNTHETIC_DIR/window.xml" <<'PY'
import re, sys, xml.etree.ElementTree as ET
for node in ET.parse(sys.argv[1]).iter("node"):
    if "Fourth" not in (node.get("text"), node.get("content-desc")):
        continue
    x1, y1, x2, y2 = map(int, re.findall(r"\d+", node.get("bounds")))
    print((x1+x2)//2, (y1+y2)//2)
    break
else:
    sys.exit(1)
PY
  )"; then break; fi
  sleep 1
done
test -n "$POINT"
read -r WEB_X WEB_Y <<< "$POINT"
adb shell input tap "$WEB_X" "$WEB_Y"
for _ in $(seq 1 25); do
  LOG="$(adb logcat -d -s CiPointSynthetic:I)"
  [[ "$LOG" == *"web-visible "* ]] && break
  sleep 1
done
test "$(wc -l < "$CI_SYNTHETIC_DIR/web-operations")" -eq 1
WEB_ID="$(cat "$CI_SYNTHETIC_DIR/web-operations")"
[[ "$(grep -Fc "web-visible $WEB_ID Fourth" <<< "$LOG")" == 1 ]]
echo "CI_WEB_RETURN=$WEB_ID Fourth"
