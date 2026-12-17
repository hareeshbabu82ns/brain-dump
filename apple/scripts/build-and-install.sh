#!/bin/sh
# Build Brain dump and install it on every paired iPhone or iPad over Wi-Fi.
# Runs on the Mac Studio. A free Apple account's install expires after 7 days,
# so run this on every push and at least every 5 days (see README.md here).
set -eu
cd "$(dirname "$0")/.."

xcodegen generate
xcodebuild -project BrainDump.xcodeproj -scheme BrainDump \
  -destination 'generic/platform=iOS' -derivedDataPath build \
  -allowProvisioningUpdates build

APP=build/Build/Products/Debug-iphoneos/BrainDump.app
xcrun devicectl list devices --json-output build/devices.json >/dev/null
for id in $(python3 -c "import json;d=json.load(open('build/devices.json'));print(' '.join(x['identifier'] for x in d['result']['devices'] if x['connectionProperties'].get('pairingState')=='paired'))"); do
  echo "Installing on $id"
  xcrun devicectl device install app --device "$id" "$APP" || echo "Could not reach $id, will try next run"
done

# Mac app, signed locally
xcodebuild -project BrainDump.xcodeproj -scheme BrainDump \
  -destination 'platform=macOS' -derivedDataPath build -allowProvisioningUpdates build
