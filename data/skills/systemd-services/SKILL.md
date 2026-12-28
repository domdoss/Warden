---
name: systemd-services
description: "macOS: Warden services are launchd LaunchAgents (com.warden.*), not systemd. List/start/stop/restart/log via launchctl and log show."
---

## Steps (macOS)
1. List: `launchctl list | grep com.warden`
2. Status: `launchctl print gui/$(id -u)/com.warden.warden`
3. Restart: `launchctl kickstart -k gui/$(id -u)/com.warden.warden`
4. Stop: `launchctl bootout gui/$(id -u)/com.warden.warden`
5. Start: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.warden.warden.plist`
6. Logs: `log show --last 5m --predicate 'process == "node"'` or `~/Library/Application Support/Warden/logs/`
