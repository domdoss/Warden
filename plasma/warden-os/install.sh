#!/usr/bin/env bash
# Warden OS — one-unit install for the whole visual chain:
#   boot (systemd-boot UKI splash + Plymouth) -> SDDM -> KSplash -> Plasma desktop
#
# Usage:
#   ./install.sh            user-level theme install + apply (no sudo)
#   ./install.sh --system   also installs SDDM/Plymouth + boot entries (needs sudo)
#
# Everything is idempotent. Boot files are backed up to /root/warden-boot-backup
# the first time --system is run.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SYSTEM=0
[[ "${1:-}" == "--system" ]] && SYSTEM=1

say() { printf '\033[1;38;2;255;122;69m==>\033[0m %s\n' "$*"; }

# ── 1. user-level install ───────────────────────────────────────────────────
say "installing Plasma user assets"
install -d "$HOME/.local/share/color-schemes" \
           "$HOME/.local/share/plasma/desktoptheme" \
           "$HOME/.local/share/plasma/wallpapers" \
           "$HOME/.local/share/plasma/plasmoids" \
           "$HOME/.local/share/plasma/look-and-feel" \
           "$HOME/.local/share/icons/hicolor/scalable/apps"

install -m644 "$HERE/colorschemes/WardenRed.colors" "$HOME/.local/share/color-schemes/WardenRed.colors"
cp -a "$HERE/desktoptheme/warden-black/." "$HOME/.local/share/plasma/desktoptheme/warden-black/"
cp -a "$HERE/wallpapers/com.warden.desktop/." "$HOME/.local/share/plasma/wallpapers/com.warden.desktop/"
for p in "$HERE"/plasmoids/*/; do
    name="$(basename "$p")"
    cp -a "$p." "$HOME/.local/share/plasma/plasmoids/$name/"
done
rm -rf "$HOME/.local/share/plasma/look-and-feel/org.warden.os"
cp -a "$HERE/look-and-feel/org.warden.os" "$HOME/.local/share/plasma/look-and-feel/"
install -m644 "$HERE/assets/warden-mark.svg" "$HOME/.local/share/icons/hicolor/scalable/apps/warden-mark.svg"
# Warden avatar as the user avatar (SDDM / lock screen)
install -m644 "$HERE/wallpapers/com.warden.desktop/contents/ui/assets/hero.png" "$HOME/.face.icon"
say "user assets installed"

# ── 2. apply the global theme ───────────────────────────────────────────────
if command -v plasma-apply-lookandfeel >/dev/null 2>&1; then
    say "applying global theme org.warden.os"
    plasma-apply-lookandfeel -a org.warden.os \
        || plasma-apply-lookandfeel -a "$HOME/.local/share/plasma/look-and-feel/org.warden.os" \
        || true
fi
if command -v kbuildsycoca6 >/dev/null 2>&1; then
    kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
fi

[[ $SYSTEM -eq 0 ]] && { say "done (user). re-run with --system for SDDM/Plymouth/boot."; exit 0; }

# ── 3. system-level: SDDM + Plymouth + boot ─────────────────────────────────
if [[ $EUID -ne 0 ]]; then
    exec sudo -E "$0" --system "$@"
fi

say "installing global theme system-wide"
rm -rf /usr/share/plasma/look-and-feel/org.warden.os
cp -a "$HERE/look-and-feel/org.warden.os" /usr/share/plasma/look-and-feel/org.warden.os

say "installing SDDM theme"
rm -rf /usr/share/sddm/themes/warden-os
cp -a "$HERE/sddm/warden-os" /usr/share/sddm/themes/warden-os
chmod -R a+rX /usr/share/sddm/themes/warden-os
install -d /etc/sddm.conf.d
cat > /etc/sddm.conf.d/10-warden.conf <<'EOF'
[Theme]
Current=warden-os

[General]
Numlock=on
EOF

say "installing Plymouth theme"
rm -rf /usr/share/plymouth/themes/warden-os
cp -a "$HERE/plymouth/warden-os" /usr/share/plymouth/themes/warden-os
chmod -R a+rX /usr/share/plymouth/themes/warden-os
plymouth-set-default-theme warden-os

say "wiring boot: UKI splash + mkinitcpio hook + cmdline"
mkdir -p /root/warden-boot-backup
for f in /etc/mkinitcpio.conf /etc/kernel/cmdline /etc/mkinitcpio.d/linux.preset; do
    [[ -f "$f" ]] && [[ ! -f "/root/warden-boot-backup/$(basename "$f").bak" ]] \
        && cp "$f" "/root/warden-boot-backup/$(basename "$f").bak"
done
install -m644 "$HERE/build/boot-splash.bmp" /boot/warden-splash.bmp

python3 - "$HERE/build/boot-splash.bmp" <<'PY'
import re, sys

p = "/etc/mkinitcpio.conf"
s = open(p).read()
if " plymouth " not in s and re.search(r"^HOOKS=\(.*\)$", s, re.M):
    s = re.sub(r"^(HOOKS=\((?:base|systemd) )", r"\1plymouth ", s, count=1, flags=re.M)
    open(p, "w").write(s)

p = "/etc/kernel/cmdline"
try:
    s = open(p).read().strip()
except FileNotFoundError:
    s = ""
for tok in ("quiet", "splash"):
    if tok not in s.split():
        s = (s + " " + tok).strip()
open(p, "w").write(s + "\n")

p = "/etc/mkinitcpio.d/linux.preset"
import pathlib
if pathlib.Path(p).exists():
    s = open(p).read()
    s = re.sub(r"--splash \S+", "--splash /boot/warden-splash.bmp", s)
    open(p, "w").write(s)
print("boot config updated")
PY

say "rebuilding unified kernel image"
mkinitcpio -P

if command -v systemctl >/dev/null 2>&1; then
    say "switching display manager: ly -> sddm"
    systemctl disable ly@tty1.service 2>/dev/null || true
    systemctl disable ly@tty2.service 2>/dev/null || true
    systemctl enable sddm.service
fi

say "done (system). reboot to walk the chain: UKI splash -> Plymouth -> SDDM -> KSplash -> desktop"
