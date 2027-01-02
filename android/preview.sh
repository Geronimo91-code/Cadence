#!/usr/bin/env bash
# Runs on the CI emulator: installs the debug build, draws the widget and checks the connect link.
set -e
mkdir -p android/shots
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
shot() { adb exec-out screencap -p > "android/shots/$1.png"; }
for mode in no yes; do
  adb shell cmd uimode night $mode; sleep 2
  adb shell am start -W -S -n app.yosh.coach/.PreviewActivity; sleep 3; shot "widget-night-$mode"
done
adb logcat -c
KEY="ciuser.$(printf 'a%.0s' $(seq 48))"
adb shell "am start -W -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d 'yosh-widget://connect?k=$KEY' app.yosh.coach"; sleep 4; shot connect
adb shell run-as app.yosh.coach cat shared_prefs/widget.xml | tee android/shots/prefs-after-connect.txt
adb shell am start -W -n app.yosh.coach/.LauncherActivity; sleep 8; shot launcher
adb logcat -d -v brief AndroidRuntime:E '*:S' | tee android/shots/crashes.txt
! grep -q app.yosh.coach android/shots/crashes.txt
