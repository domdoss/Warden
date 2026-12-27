import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import sharp from 'sharp';

const pexecFile = promisify(execFile);

export type SessionType = 'wayland' | 'x11' | 'unknown';

export type MouseButton = 'left' | 'right' | 'middle';

export interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WindowInfo {
  id: string;
  title: string;
  app: string;
}

/** Detect the current desktop session type from the XDG_SESSION_TYPE env var. */
export function detectSession(): SessionType {
  const t = process.env.XDG_SESSION_TYPE;
  if (t === 'wayland') return 'wayland';
  if (t === 'x11') return 'x11';
  return 'unknown';
}

function requireSession(): SessionType {
  const s = detectSession();
  if (s === 'unknown') {
    throw new Error(
      'desktop-control: unknown session type (set XDG_SESSION_TYPE=wayland|x11)',
    );
  }
  return s;
}

// --- ydotool button codes (libinput button codes as hex) ---
// 0xC0 = left, 0xC1 = right, 0xC2 = middle (BTN_LEFT/BTN_RIGHT/BTN_MIDDLE).
const YDOTOOL_BUTTON: Record<MouseButton, string> = {
  left: '0xC0',
  right: '0xC1',
  middle: '0xC2',
};

// xdotool button numbers: 1=left, 2=middle, 3=right.
const XDOTOOL_BUTTON: Record<MouseButton, string> = {
  left: '1',
  middle: '2',
  right: '3',
};

const IS_MAC = process.platform === 'darwin';

function macErr(e: unknown): Error {
  const msg = String((e as any)?.message || e);
  if (/not authorized|permission|assistive|access/i.test(msg)) {
    return new Error('desktop-control: macOS permission denied — grant Accessibility + Screen Recording to the node binary in System Settings → Privacy & Security (' + msg + ')');
  }
  return e instanceof Error ? e : new Error(msg);
}

async function macRun(cmd: string, args: string[]): Promise<void> {
  try { await pexecFile(cmd, args); } catch (e) { throw macErr(e); }
}

export async function mouseMove(x: number, y: number): Promise<void> {
  if (IS_MAC) { await macRun('cliclick', [`m:${x},${y}`]); return; }
  const s = requireSession();
  if (s === 'wayland') {
    await pexecFile('ydotool', ['move', '--abs', String(x), String(y)]);
  } else {
    await pexecFile('xdotool', ['mousemove', String(x), String(y)]);
  }
}

export async function mouseClick(button: MouseButton = 'left'): Promise<void> {
  if (IS_MAC) {
    const code = button === 'right' ? 'rc' : button === 'middle' ? 'mc' : 'c';
    await macRun('cliclick', [`${code}:.`]);
    return;
  }
  const s = requireSession();
  if (s === 'wayland') {
    await pexecFile('ydotool', ['click', YDOTOOL_BUTTON[button]]);
  } else {
    await pexecFile('xdotool', ['click', XDOTOOL_BUTTON[button]]);
  }
}

export async function mouseScroll(amount: number): Promise<void> {
  const abs = Math.abs(amount);
  if (abs === 0) return;
  if (IS_MAC) {
    await macRun('cliclick', [`${amount > 0 ? 'wd' : 'wu'}:${abs}`]);
    return;
  }
  const s = requireSession();
  if (s === 'wayland') {
    // 0x10 = wheel down, 0x11 = wheel up (libinput BTN_FORWARD / BTN_BACK used
    // as a stand-in — ydotool maps these to scroll events on most compositors).
    const code = amount > 0 ? '0x10' : '0x11';
    const args: string[] = ['click'];
    for (let i = 0; i < abs; i++) args.push(code);
    await pexecFile('ydotool', args);
  } else {
    const btn = amount > 0 ? '5' : '4';
    const args: string[] = ['click'];
    for (let i = 0; i < abs; i++) args.push(btn);
    await pexecFile('xdotool', args);
  }
}

export async function keyboardType(text: string): Promise<void> {
  if (IS_MAC) { await macRun('cliclick', [`t:${text}`]); return; }
  const s = requireSession();
  if (s === 'wayland') {
    await pexecFile('wtype', [text]);
  } else {
    await pexecFile('xdotool', ['type', text]);
  }
}


/**
 * Press a single key, optionally with modifiers held.
 * `key` should be a libinput key name for Wayland (e.g. "Return", "Escape",
 * "a") or an xdotool key name for X11 (e.g. "Return", "Escape", "a").
 * `mods` are lower-case modifier names: "ctrl", "shift", "alt", "super".
 */
export async function keyboardKey(key: string, mods: string[] = []): Promise<void> {
  if (IS_MAC) {
    const macMods: Record<string, string> = { ctrl: 'control down', control: 'control down', shift: 'shift down', alt: 'option down', option: 'option down', super: 'command down', cmd: 'command down', command: 'command down' };
    const using = mods.map((m) => macMods[m.toLowerCase()]).filter(Boolean);
    const usingClause = using.length ? ` using {${using.join(', ')}}` : '';
    const codes: Record<string, number> = { return: 36, enter: 36, escape: 53, esc: 53, tab: 48, space: 49, delete: 51, backspace: 51, up: 126, down: 125, left: 123, right: 124, home: 115, end: 119, pageup: 116, pagedown: 121 };
    const code = codes[key.toLowerCase()];
    const script = code !== undefined
      ? `tell application "System Events" to key code ${code}${usingClause}`
      : `tell application "System Events" to keystroke ${JSON.stringify(key)}${usingClause}`;
    await macRun('osascript', ['-e', script]);
    return;
  }
  const s = requireSession();
  if (s === 'wayland') {
    // wtype: -M <mod> for each held modifier, then -k <key>.
    const args: string[] = [];
    for (const m of mods) {
      args.push('-M', m);
    }
    args.push('-k', key);
    await pexecFile('wtype', args);
  } else {
    const combo = mods.length > 0 ? `${mods.join('+')}+${key}` : key;
    await pexecFile('xdotool', ['key', combo]);
  }
}

/** True on a KDE Plasma session (XDG_CURRENT_DESKTOP=KDE / KDE_FULL_SESSION=true). */
function isKde(): boolean {
  return /^kde/i.test(process.env.XDG_CURRENT_DESKTOP || '') || process.env.KDE_FULL_SESSION === 'true';
}

/**
 * Capture a screenshot, optionally cropped to `region`. Returns a PNG Buffer.
 * KDE Plasma Wayland doesn't implement wlr-screencopy, so `grim` fails there —
 * use Spectacle (KDE's own tool, via KWin's privileged path) and crop with sharp
 * if a region is requested. Other Wayland compositors (sway/Hyprland) use `grim`;
 * X11 uses `scrot`.
 */
export async function screenshot(region?: Region): Promise<Buffer> {
  if (IS_MAC) {
    const tmp = `/tmp/warden-shot-${process.pid}-${Date.now()}.png`;
    const args = ['-x', '-t', 'png'];
    if (region) args.push('-R', `${region.x},${region.y},${region.w},${region.h}`);
    args.push(tmp);
    try {
      await pexecFile('screencapture', args, { timeout: 15000 });
      return await fs.promises.readFile(tmp);
    } catch (e) { throw macErr(e); }
    finally { try { await fs.promises.unlink(tmp); } catch { /* ignore */ } }
  }
  const s = requireSession();
  if (s === 'wayland' && isKde()) {
    const tmp = `/tmp/warden-shot-${process.pid}-${Date.now()}.png`;
    try {
      await pexecFile('spectacle', ['-b', '-n', '-f', '-o', tmp], { timeout: 15000 });
      const full = await fs.promises.readFile(tmp);
      if (region) {
        return await sharp(full)
          .extract({ left: region.x, top: region.y, width: region.w, height: region.h })
          .png()
          .toBuffer();
      }
      return full;
    } finally {
      try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
    }
  }
  if (s === 'wayland') {
    const args = region
      ? ['-g', `${region.x},${region.y} ${region.w}x${region.h}`, '-']
      : ['-'];
    const { stdout } = await pexecFile('grim', args, { encoding: 'buffer' });
    return stdout as unknown as Buffer;
  }
  const args = region
    ? ['-a', `${region.x},${region.y},${region.w},${region.h}`, '-']
    : ['-'];
  const { stdout } = await pexecFile('scrot', args, { encoding: 'buffer' });
  return stdout as unknown as Buffer;
}

/**
 * List all open windows. Tries `hyprctl clients -j` first on Wayland and falls
 * back to `swaymsg -t get_tree` if hyprctl is not available. On X11 uses
 * `wmctrl -l`.
 */
export async function windowList(): Promise<WindowInfo[]> {
  if (IS_MAC) {
    try {
      const { stdout } = await pexecFile('osascript', ['-e', 'tell application "System Events" to get name of every process whose background only is false']);
      return String(stdout).split(',').map((s) => s.trim()).filter(Boolean).map((name) => ({ id: name, title: name, app: name }));
    } catch (e) { throw macErr(e); }
  }
  const s = requireSession();
  if (s === 'wayland') {
    try {
      const { stdout } = await pexecFile('hyprctl', ['clients', '-j']);
      return parseHyprctlClients(stdout);
    } catch (e) {
      // Fall back to swaymsg.
      const { stdout } = await pexecFile('swaymsg', ['-t', 'get_tree']);
      return parseSwayTree(stdout);
    }
  } else {
    const { stdout } = await pexecFile('wmctrl', ['-l']);
    return parseWmctrl(stdout);
  }
}

interface HyprctlClient {
  address?: string;
  title?: string;
  class?: string;
}

function parseHyprctlClients(stdout: string): WindowInfo[] {
  const clients: HyprctlClient[] = JSON.parse(stdout);
  return clients
    .filter((c) => c.address)
    .map((c) => ({
      id: c.address as string,
      title: c.title ?? '',
      app: c.class ?? '',
    }));
}

interface SwayNode {
  id?: number;
  name?: string;
  app_id?: string;
  window_properties?: { class?: string; title?: string };
  nodes?: SwayNode[];
  floating_nodes?: SwayNode[];
}

function parseSwayTree(stdout: string): WindowInfo[] {
  const root: SwayNode = JSON.parse(stdout);
  const out: WindowInfo[] = [];
  const walk = (n: SwayNode): void => {
    if (n.name && (n.app_id || n.window_properties?.class)) {
      out.push({
        id: String(n.id),
        title: n.name,
        app: n.app_id ?? n.window_properties?.class ?? '',
      });
    }
    for (const c of n.nodes ?? []) walk(c);
    for (const c of n.floating_nodes ?? []) walk(c);
  };
  walk(root);
  return out;
}

/**
 * wmctrl -l output format:
 * `0x00800004  0 the user Terminal`
 * Columns: id, desktop, "doms-laptop <title>" (the remainder is the host-prefixed
 * window title). We keep the full remainder as both title and app — wmctrl
 * does not expose the application class.
 */
function parseWmctrl(stdout: string): WindowInfo[] {
  const lines = stdout.split('\n').filter((l) => l.trim().length > 0);
  return lines.map((line) => {
    const m = /^(\S+)\s+\d+\s+(.*)$/.exec(line);
    if (!m) return { id: '', title: line, app: line };
    const id = m[1];
    const title = m[2];
    return { id, title, app: title };
  });
}

export async function windowFocus(id: string): Promise<void> {
  if (IS_MAC) {
    await macRun('osascript', ['-e', `tell application "System Events" to set frontmost of process ${JSON.stringify(id)} to true`]);
    return;
  }
  const s = requireSession();
  if (s === 'wayland') {
    await pexecFile('hyprctl', [
      'dispatch',
      'focuswindow',
      `address:${id}`,
    ]);
  } else {
    await pexecFile('wmctrl', ['-i', '-a', id]);
  }
}

export async function windowClose(id: string): Promise<void> {
  if (IS_MAC) {
    await macRun('osascript', ['-e', `tell application ${JSON.stringify(id)} to quit`]);
    return;
  }
  const s = requireSession();
  if (s === 'wayland') {
    await pexecFile('hyprctl', [
      'dispatch',
      'closewindow',
      `address:${id}`,
    ]);
  } else {
    await pexecFile('wmctrl', ['-i', '-c', id]);
  }
}