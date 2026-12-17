# Auto build and install (free Apple account)

1. In Xcode, sign in with your Apple ID (Settings > Accounts) and note your Personal Team id. Put it in `project.yml` as `DEVELOPMENT_TEAM`.
2. Pair each iPhone and iPad with the Mac once over USB, and turn on Developer Mode on each device.
3. Run `./build-and-install.sh` once by hand and trust the developer profile on each device (Settings > General > VPN & Device Management).
4. Schedule it: a launchd job on the Mac Studio that runs every 5 days, plus a git hook or a small webhook that runs it on every push.

Limits of a free account: 3 devices, 3 apps per device, 10 App IDs, and installs expire after 7 days.
