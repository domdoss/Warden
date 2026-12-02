#!/usr/bin/env bash
# Wait for the tailnet before Warden starts.
#
# tailscaled is a SYSTEM service, so a user unit cannot Requires= or After= it
# (different systemd manager). What we can do is wait for the daemon to answer
# and for tailscale0 to have an address. Non-fatal by design: the dashboard and
# the phone reach Warden over the tailnet, but the LAN still works, and a
# missing tailnet must not stop the assistant from booting.
set -u
for _ in $(seq 1 20); do
  if tailscale status --json >/dev/null 2>&1; then
    ip=$(tailscale ip -4 2>/dev/null | head -1)
    [ -n "$ip" ] && { echo "warden: tailnet up ($ip)"; exit 0; }
  fi
  sleep 1
done
echo "warden: WARNING — tailnet not up after 20s; phone/dashboard access over tailscale will fail until tailscaled recovers" >&2
exit 0
