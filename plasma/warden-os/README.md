# Warden OS — one-unit theme

Everything from power-on to the desktop, one palette, one mark, one installer.

```
boot:   systemd-boot UKI splash  ->  Plymouth (warden-os)
login:  SDDM (warden-os theme)   ->  avatar wallpaper, mark, wordmark
splash: KSplash (org.warden.os)  ->  mark + progress ticks
desk:   Plasma global theme      ->  WardenRed colors, warden-black theme,
                                     live hologram wallpaper, warden applets
```

## Layout

| Path | What |
|---|---|
| `assets/` | the Warden mark (hex + W) and the four warden avatar wallpapers |
| `tools/build_assets.py` | regenerates every derived PNG/BMP (sddm bg, wyland, ticks, wordmark) from the palette + wallpapers |
| `colorschemes/WardenRed.colors` | KDE color scheme (base of every color in the unit) |
| `desktoptheme/warden-black/` | Plasma desktop theme |
| `wallpapers/com.warden.desktop/` | the live hologram wallpaper plugin (LATTICE default, gaze, labels, rings) |
| `plasmoids/com.warden.*` | the Warden widgets (dock, stats, tabs, pad, chat, orb, console, dashboard) |
| `look-and-feel/org.warden.os/` | Plasma global theme: colors + plasma theme + KSplash + preview |
| `sddm/warden-os/` | SDDM login theme (QML, based on the Plasma greeter components) |
| `plymouth/warden-os/` | script-plugin boot splash (mark, wordmark, progress ticks) |
| `build/` | generated binaries used by the installers |

## Install

```sh
./install.sh            # user-level: colors, plasma theme, wallpaper, plasmoids,
                        #             global theme, SDDM/Plymouth packages staged
./install.sh --system   # + SDDM theme, Plymouth theme, sd-boot UKI splash,
                        #   mkinitcpio plymouth hook, quiet+splash cmdline,
                        #   rebuild UKI, switch ly -> sddm
```

`--system` backs up `/etc/mkinitcpio.conf`, `/etc/kernel/cmdline` and
`/etc/mkinitcpio.d/linux.preset` to `/root/warden-boot-backup/` before editing.

## Rollback

- Display manager: `sudo systemctl disable sddm && sudo systemctl enable ly@tty1`
- Boot: restore the three files from `/root/warden-boot-backup/`, then `sudo mkinitcpio -P`
- SDDM theme: set `Current=breeze` in `/etc/sddm.conf.d/10-warden.conf`
- Plymouth: `sudo plymouth-set-default-theme fade-in` (or remove the hook)

## Rebuilding assets

```sh
python3 tools/build_assets.py
```

Requires `rsvg-convert` and Pillow. The palette at the top of the script mirrors
`colorschemes/WardenRed.colors`.
