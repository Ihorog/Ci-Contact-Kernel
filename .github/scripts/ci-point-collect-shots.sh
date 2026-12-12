#!/usr/bin/env bash
set -euo pipefail

# connectedDebugAndroidTest uninstalls both packages and deletes their files.
# Run just the rendering fixture with adb so the files survive until export.
out="${GITHUB_WORKSPACE:?}/ci-point-shots"
mkdir -p "$out"
apk=android/ci-point/app/build/outputs/apk
debug="$apk/debug/app-debug.apk"
tests="$apk/androidTest/debug/app-debug-androidTest.apk"
aapt="$(find "$ANDROID_HOME/build-tools" -name aapt -type f | sort -V | tail -1)"
package_name() {
  "$aapt" dump badging "$1" | sed -n "s/package: name='\\([^']*\\)'.*/\\1/p"
}
pkg="$(package_name "$debug")"
test_pkg="$(package_name "$tests")"
test -n "$pkg" && test -n "$test_pkg"
adb install -r -t "$debug"
adb install -r -t "$tests"
adb shell am instrument -w -e class 'ua.cimeika.cipoint.CiPointHoneycombTest#rendersFoldedUnfoldedAndSwipedHoneycomb' \
  "$test_pkg/androidx.test.runner.AndroidJUnitRunner" | tee "$RUNNER_TEMP/ci-render.log"
grep -F 'OK (1 test)' "$RUNNER_TEMP/ci-render.log"
for name in ci-folded.png ci-unfolded.png ci-swiped.png; do
  adb exec-out run-as "$pkg" cat "files/$name" > "$out/$name"
  file "$out/$name" | grep -F 'PNG image data'
done
