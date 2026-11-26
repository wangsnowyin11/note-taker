#!/bin/sh
# Wraps the built audio-helper binary in a minimal, ad-hoc signed .app bundle.
#
# Why: macOS attributes privacy permissions to the "responsible" app, i.e. the app that launched
# the helper. If that app's Info.plist has no NSAudioCaptureUsageDescription (most terminals and
# IDEs), macOS refuses the system-audio request without showing any prompt. Launched through
# LaunchServices from its own bundle, the helper is its own responsible app and prompts under the
# name "audio-helper":
#
#   tools/make-app.sh
#   open -n -W --stdout out.log --stderr err.log .build/AudioHelper.app --args \
#       record --out /absolute/dir --seconds 10 --mode online
#
# The shipped product does not need this: the Electron app is the responsible app and must
# declare both usage strings itself.
set -eu
cd "$(dirname "$0")/.."
CONFIG="${1:-debug}"
swift build -c "$CONFIG"
BIN="$(swift build -c "$CONFIG" --show-bin-path)/audio-helper"
APP=".build/AudioHelper.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp "$BIN" "$APP/Contents/MacOS/audio-helper"
cp Sources/audio-helper/Info.plist "$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c 'Add :CFBundleExecutable string audio-helper' \
    -c 'Add :CFBundlePackageType string APPL' \
    -c 'Add :LSUIElement bool true' "$APP/Contents/Info.plist"
codesign --force --sign - "$APP"
echo "$PWD/$APP"
