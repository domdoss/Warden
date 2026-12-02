import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { logger } from './logger.js';

/**
 * Tailscale — full (root/TUN) install, driven by the CLI.
 *
 * Warden installs the official static `tailscale`/`tailscaled` binaries (bundled
 * under bin/ or found on PATH) and runs tailscaled as a system service via a
 * one-time sudo/pkexec step at first run. This is what lets a dashboard be
 * shared privately over the tailnet (`tailscale serve`) and what the paid
 * Android app rides on to reach Warden.
 *
 * Nothing here is public-internet exposure: Serve is tailnet-only (viewers must
 * be logged into Tailscale). We deliberately never call `tailscale funnel`.
 */

const PROJECT_ROOT = process.cwd();

/** Prefer the bundled static binary, then fall back to PATH. */
function findBin(name: 'tailscale' | 'tailscaled'): string | null {
  const bundled = path.join(PROJECT_ROOT, 'bin', name);
  if (fs.existsSync(bundled)) return bundled;
  const which = spawnSync('which', [name], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
  return null;
}

export function tailscaleBin(): string | null {
  return findBin('tailscale');
}

export function tailscaledBin(): string | null {
  return findBin('tailscaled');
}

export function isInstalled(): boolean {
  return Boolean(findBin('tailscale'));
}

export function isRunning(): boolean {
  return status().running;
}

interface RunResult {
  ok: boolean;
  out: string;
  err: string;
}

function run(args: string[], timeoutMs = 30_000): RunResult {
  const bin = findBin('tailscale');
  if (!bin) return { ok: false, out: '', err: 'tailscale not installed' };
  const r = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env },
  });
  return {
    ok: r.status === 0,
    out: (r.stdout || '').trim(),
    err: (r.stderr || '').trim() || (r.error ? String(r.error.message) : ''),
  };
}

export interface TailscaleStatus {
  installed: boolean;
  running: boolean;
  active: boolean;
  backendState: string;
  ip: string;
  hostname: string;
  dnsName: string;
  peers: string[];
  error?: string;
}

export function status(): TailscaleStatus {
  const inst = isInstalled();
  if (!inst) {
    return {
      installed: false,
      running: false,
      active: false,
      backendState: '',
      ip: '',
      hostname: '',
      dnsName: '',
      peers: [],
    };
  }
  const r = run(['status', '--json']);
  if (!r.ok) {
    return {
      installed: true,
      running: false,
      active: false,
      backendState: '',
      ip: '',
      hostname: '',
      dnsName: '',
      peers: [],
      error: r.err || 'tailscale status failed',
    };
  }
  try {
    const d = JSON.parse(r.out) as {
      BackendState?: string;
      Self?: { TailscaleIPs?: string[]; HostName?: string; DNSName?: string };
      Peer?: Record<string, { HostName?: string; DNSName?: string; TailscaleIPs?: string[] }>;
    };
    const self = d.Self || {};
    const peers = Object.values(d.Peer || {}).map((p) => p.HostName || p.DNSName || '');
    const backendState = d.BackendState || '';
    return {
      installed: true,
      running: backendState !== '' ,
      active: backendState === 'Running',
      backendState,
      ip: (self.TailscaleIPs || [])[0] || '',
      hostname: self.HostName || '',
      dnsName: (self.DNSName || '').replace(/\.$/, ''),
      peers,
    };
  } catch (e) {
    return {
      installed: true,
      running: false,
      active: false,
      backendState: '',
      ip: '',
      hostname: '',
      dnsName: '',
      peers: [],
      error: String((e as Error)?.message || e),
    };
  }
}

/** `tailscale up` — returns the login URL when interactive auth is required. */
export function up(authKey?: string): { ok: boolean; authUrl?: string; out: string; err: string } {
  const args = ['up'];
  if (authKey) args.push('--auth-key', authKey);
  const r = run(args, 120_000);
  const authUrl =
    [r.out, r.err]
      .map((s) => s.match(/https:\/\/login\.tailscale\.com\/\S+/)?.[0])
      .find(Boolean) || undefined;
  return { ok: r.ok, authUrl, out: r.out, err: r.err };
}

export function down(): { ok: boolean; out: string; err: string } {
  return run(['down']);
}

export function logout(): { ok: boolean; out: string; err: string } {
  return run(['logout']);
}

export function ipv4(): string {
  return run(['ip', '-4']).out.split('\n')[0]?.trim() || '';
}

/** Expose a local port privately on the tailnet (Serve — never Funnel). */
export function serve(port: number): { ok: boolean; url?: string; out: string; err: string } {
  const r = run(['serve', '--bg', `http://127.0.0.1:${port}`], 60_000);
  const url = r.out.match(/https:\/\/\S+\.ts\.net\/?/)?.[0];
  return { ok: r.ok, url, out: r.out, err: r.err };
}

/**
 * Install + start tailscaled as a system service via a one-time sudo/pkexec
 * step. Uses the bundled static binaries when present. Idempotent.
 */
export function ensureDaemon(): { ok: boolean; out: string; err: string } {
  // Already running as a system service?
  if (isRunning()) return { ok: true, out: 'tailscaled already running', err: '' };

  const tsd = findBin('tailscaled');
  if (!tsd) return { ok: false, out: '', err: 'tailscaled binary not found (bundle missing)' };

  // Prefer systemctl if a unit exists; otherwise start tailscaled directly with
  // pkexec (prompts for the one-time password in a desktop session).
  const hasUnit = spawnSync('systemctl', ['list-unit-files', 'tailscaled.service'], { encoding: 'utf8' });
  if (hasUnit.status === 0 && (hasUnit.stdout || '').includes('tailscaled.service')) {
    const r = spawnSync('pkexec', ['systemctl', 'enable', '--now', 'tailscaled'], { encoding: 'utf8' });
    return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
  }

  const stateDir = path.join(PROJECT_ROOT, 'data', 'tailscale');
  const stateFile = path.join(stateDir, 'tailscaled.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const user = os.userInfo().username;
  // Standard socket path so the unprivileged `tailscale` CLI finds the root-run
  // daemon; --operator lets that user drive it without sudo afterwards.
  const sock = '/var/run/tailscale/tailscaled.sock';
  const cmd = `mkdir -p /var/run/tailscale && exec "${tsd}" --socket ${sock} --state "${stateFile}" --operator "${user}"`;
  try {
    const child = spawn('pkexec', ['sh', '-c', cmd], { detached: true, stdio: 'ignore' });
    child.unref();
    logger.info({ sock }, 'tailscaled start requested via pkexec');
    return { ok: true, out: 'tailscaled start requested (pkexec)', err: '' };
  } catch (e) {
    return { ok: false, out: '', err: String((e as Error)?.message || e) };
  }
}
