#!/usr/bin/env bash
set -euo pipefail

# android-emulator-runner starts a fresh shell for each line of its script.
out="${GITHUB_WORKSPACE:?}/ci-point-shots"
mkdir -p "$out"
for name in ci-folded.png ci-unfolded.png ci-swiped.png; do
  for pkg in ua.cimeika.ci.click17 ua.cimeika.ci; do
    if adb pull "/sdcard/Android/data/$pkg/files/$name" "$out/$name"; then
      break
    fi
  done
  test -s "$out/$name"
done
