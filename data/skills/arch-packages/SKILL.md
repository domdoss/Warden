---
name: arch-packages
description: "macOS: packages come from Homebrew (brew), not pacman. Install/search/list/upgrade with brew; no sudo needed."
---

## Steps (macOS)
1. Install: `brew install <pkg>` (no sudo)
2. Search: `brew search <name>`
3. List: `brew list`
4. Upgrade: `brew update && brew upgrade`
5. Uninstall: `brew uninstall <pkg>`
6. Services from brew: `brew services list|start|stop <pkg>` (launchd)
