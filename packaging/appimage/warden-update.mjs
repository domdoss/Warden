#!/usr/bin/env node
// Auto-update Warden from git (https://github.com/domdoss/Warden, branch main).
// Fetches the latest commit tarball, syncs source into the installed runtime,
// recompiles dist/ (host + agent-runner) with the bundled TypeScript, and
// restarts the systemd user service.
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const INSTALL = path.dirname(new URL(import.meta.url).pathname);
const REPO = process.env.WARDEN_GIT_REPO || 'domdoss/Warden';
const BRANCH = process.env.WARDEN_GIT_BRANCH || 'main';
const SHA_FILE = path.join(INSTALL, '.git-sha');

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': 'warden-updater', Accept: 'application/vnd.github+json' } }, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return fetchJson(res.headers.location).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`GET ${url} -> ${res.statusCode}`));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch (e) { reject(e); }
        });
      })
      .on('error', reject);
  });
}

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': 'warden-updater' } }, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
          res.resume();
          return download(res.headers.location, dest, redirects + 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`GET ${url} -> ${res.statusCode}`));
        }
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve()));
        out.on('error', reject);
      })
      .on('error', reject);
  });
}

function run(cmd, args, opts = {}) {
  log('$', cmd, args.join(' '));
  execFileSync(cmd, args, { stdio: 'inherit', ...opts });
}

function syncDir(src, dst, extra = []) {
  fs.mkdirSync(dst, { recursive: true });
  const rsync = path.join(INSTALL, 'usr', 'bin', 'rsync');
  const bin = fs.existsSync(rsync) ? rsync : 'rsync';
  run(bin, ['-a', '--delete', ...extra, src + '/', dst + '/']);
}

function reapplyPathFixes() {
  // Replace build-machine paths in compiled host JS with the install dir.
  const dist = path.join(INSTALL, 'dist');
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) {
        const s = fs.readFileSync(p, 'utf8');
        if (s.includes('/opt/Warden')) fs.writeFileSync(p, s.split('/opt/Warden').join(INSTALL));
      }
    }
  };
  if (fs.existsSync(dist)) walk(dist);
}

async function main() {
  const force = process.argv.includes('--force');
  const commit = await fetchJson(`https://api.github.com/repos/${REPO}/commits/${BRANCH}`);
  const sha = commit && commit.sha;
  if (!sha) throw new Error('could not resolve latest commit sha');
  let prev = '';
  try { prev = fs.readFileSync(SHA_FILE, 'utf8').trim(); } catch {}
  if (!force && prev && prev === sha) {
    log(`already up to date (${sha.slice(0, 10)})`);
    return;
  }
  log(`updating ${prev ? prev.slice(0, 10) + ' -> ' : ''}${sha.slice(0, 10)}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-update-'));
  try {
    const tarPath = path.join(tmp, 'src.tar.gz');
    await download(`https://codeload.github.com/${REPO}/tar.gz/${sha}`, tarPath);
    const tar = fs.existsSync(path.join(INSTALL, 'usr', 'bin', 'tar'))
      ? path.join(INSTALL, 'usr', 'bin', 'tar')
      : 'tar';
    run(tar, ['-xzf', tarPath, '-C', tmp]);
    const repoDir = path.join(tmp, fs.readdirSync(tmp).find((n) => n !== 'src.tar.gz'));
    if (!fs.existsSync(path.join(repoDir, 'src', 'index.ts'))) throw new Error('bad tarball layout');

    // Sync sources into the installed runtime (keeps local data/models).
    syncDir(path.join(repoDir, 'src'), path.join(INSTALL, 'src'));
    syncDir(path.join(repoDir, 'container', 'agent-runner', 'src'), path.join(INSTALL, 'container', 'agent-runner', 'src'));
    syncDir(path.join(repoDir, 'public'), path.join(INSTALL, 'public'));
    if (fs.existsSync(path.join(repoDir, 'llm', 'bin', 'shim.py'))) {
      fs.mkdirSync(path.join(INSTALL, 'llm', 'bin'), { recursive: true });
      fs.copyFileSync(path.join(repoDir, 'llm', 'bin', 'shim.py'), path.join(INSTALL, 'llm', 'bin', 'shim.py'));
    }
    for (const f of ['package.json', 'package-lock.json', 'tsconfig.json']) {
      if (fs.existsSync(path.join(repoDir, f))) fs.copyFileSync(path.join(repoDir, f), path.join(INSTALL, f));
    }

    // Recompile host + agent-runner with bundled TypeScript.
    const node = path.join(INSTALL, 'usr', 'bin', 'node');
    const tscHost = path.join(INSTALL, 'node_modules', 'typescript', 'bin', 'tsc');
    const tscRunner = path.join(INSTALL, 'container', 'agent-runner', 'node_modules', 'typescript', 'bin', 'tsc');
    run(node, [tscHost, '-p', path.join(INSTALL, 'tsconfig.json')], { cwd: INSTALL });
    run(node, [tscRunner, '-p', path.join(INSTALL, 'container', 'agent-runner', 'tsconfig.json'),
      '--outDir', path.join(INSTALL, 'dist', 'agent-runner'), '--skipLibCheck', '--strict', 'false'],
      { cwd: path.join(INSTALL, 'container', 'agent-runner') });
    reapplyPathFixes();
    // Re-apply install-path rewrite to shim.py.
    const shim = path.join(INSTALL, 'llm', 'bin', 'shim.py');
    if (fs.existsSync(shim)) {
      let s = fs.readFileSync(shim, 'utf8');
      s = s.split('/home/dominic/.local/share/strata').join(path.join(INSTALL, 'strata'))
           .split('/opt/Warden').join(INSTALL)
           .split('~/src/llama.cpp-muse').join(path.join(INSTALL, 'llama-muse'));
      fs.writeFileSync(shim, s);
    }

    fs.writeFileSync(SHA_FILE, sha + '\n');
    log('updated to', sha);
    // Restart services if installed as systemd user units.
    try {
      execFileSync('systemctl', ['--user', 'restart', 'warden.service'], { stdio: 'inherit' });
      log('restarted warden.service');
    } catch (e) {
      log('systemd restart skipped:', e.message);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(new Date().toISOString(), 'update failed:', e && e.stack || e);
  process.exit(1);
});
