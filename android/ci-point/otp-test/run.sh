#!/bin/sh
set -eu
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
src=../app/src/main/java/ua/cimeika/cipoint
cp="${JSON_JAR:?org.json 20240303}:${ANDROID_JAR:?android-all 8.0.0_r4-robolectric-0}"
java -m jdk.compiler/com.sun.tools.javac.Main -source 17 -target 17 -cp "$cp" -d "$out" "$src/CiEmailOtp.java" "$src/CiOwnerSession.java" "$src/CiSignInActivity.java" OtpTest.java
java -cp "$out:$cp" ua.cimeika.cipoint.OtpTest
