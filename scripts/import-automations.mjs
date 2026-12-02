#!/usr/bin/env node
/**
 * Import the host's OpenCode/systemd automations into Warden's scheduler.
 *
 * Everything is created PAUSED — import only, nothing fires until you enable it
 * in the dashboard Tasks panel. The real trigger is `systemctl --user start
 * <unit>`, so each Warden task is "start the service" even when the underlying
 * automation is a oneshot timer job.
 *
 * Idempotent: skips any automation whose unit already appears in an existing
 * task prompt. Re-run safely.
 */
const BASE = process.env.WARDEN_URL || 'http://127.0.0.1:3200';

const AUTOMATIONS = [
  // ── systemd timers → faithful cron ──────────────────────────────────────
  { slug: 'aions-leads',       unit: 'aions-marketing-leads.service',  type: 'cron',  value: '0 3 * * *',   desc: 'AiOn marketing — LinkedIn lead-gen (03:00)' },
  { slug: 'aions-phone',       unit: 'aions-marketing-phone.service',  type: 'cron',  value: '0 2 * * *',   desc: 'AiOn marketing — 2am phone auto-post' },
  { slug: 'shadow-forward',    unit: 'shadow-forward.service',         type: 'cron',  value: '20 13 * * 1-5', desc: 'Trading shadow forward — post-close signal ledger (16:20 New York = 13:20 Vancouver, Mon–Fri)' },
  { slug: 'vault-check',       unit: 'vault-check.service',            type: 'cron',  value: '0 8 * * 1',    desc: 'Projects vault refresh (Mon 08:00)' },
  { slug: 'bcit-electrical-1', unit: 'bcit-watch@electrical.service',  type: 'cron',  value: '43 7 * * *',   desc: 'BCIT seat watcher — electrical (07:43)' },
  { slug: 'bcit-electrical-2', unit: 'bcit-watch@electrical.service',  type: 'cron',  value: '47 13 * * *',  desc: 'BCIT seat watcher — electrical (13:47)' },
  { slug: 'bcit-electrical-3', unit: 'bcit-watch@electrical.service',  type: 'cron',  value: '13 20 * * *',  desc: 'BCIT seat watcher — electrical (20:13)' },
  { slug: 'bcit-hmt-1',        unit: 'bcit-watch@hmt.service',         type: 'cron',  value: '43 7 * * *',   desc: 'BCIT seat watcher — hmt (07:43)' },
  { slug: 'bcit-hmt-2',        unit: 'bcit-watch@hmt.service',         type: 'cron',  value: '47 13 * * *',  desc: 'BCIT seat watcher — hmt (13:47)' },
  { slug: 'bcit-hmt-3',        unit: 'bcit-watch@hmt.service',         type: 'cron',  value: '13 20 * * *',  desc: 'BCIT seat watcher — hmt (20:13)' },

  // ── systemd timers → interval (OnUnitActiveSec) ─────────────────────────
  { slug: 'aions-post',        unit: 'aions-marketing-post.service',   type: 'interval', value: '7200000', desc: 'AiOn marketing — push next LinkedIn post (every 2h)' },
  { slug: 'aions-watch',       unit: 'aions-marketing-watch.service',  type: 'interval', value: '900000',  desc: 'AiOn marketing — poll for reach-outs (every 15m)' },
  { slug: 'nightshift-sniper', unit: 'nightshift-sniper.service',      type: 'interval', value: '600000',  desc: 'Nightshift — bounty sniper (every 10m)' },

  // ── long-running services → once (a "start the service" trigger) ────────
  { slug: 'aion',              unit: 'aion.service',                   type: 'once', value: 'PT1M', desc: 'AiOn Social brand autoposter (:8090)' },
  { slug: 'aions-share',       unit: 'aions-share.service',            type: 'once', value: 'PT1M', desc: 'AiOn social static share (:8189)' },
  { slug: 'realtors',          unit: 'realtors.service',               type: 'once', value: 'PT1M', desc: 'Listing Posters realtor content (:8080)' },
  { slug: 'mentara-bug',       unit: 'mentara-local-bug-pipeline.service', type: 'once', value: 'PT1M', desc: 'MentaraIQ local bug pipeline' },
  { slug: 'mentara-tts',       unit: 'mentara-tts.service',            type: 'once', value: 'PT1M', desc: 'MentaraIQ local voice-clone TTS (:8191)' },
  { slug: 'comfyui',           unit: 'comfyui.service',                type: 'once', value: 'PT1M', desc: 'ComfyUI — Qwen-Image 2.1 (:8188)' },
  { slug: 'comfyui-video',     unit: 'comfyui-video.service',          type: 'once', value: 'PT1M', desc: 'ComfyUI video — Wan 2.2 reels (:8190)' },
];

const promptFor = (a) =>
  `Start the "${a.desc}" automation: run \`systemctl --user start ${a.unit}\`. ` +
  `If it is a one-shot job, wait for it to finish; if a long-running service, confirm it is active with \`systemctl --user is-active ${a.unit}\`. ` +
  `Report the result in one or two sentences.`;

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { _raw: text, _status: res.status }; }
}

async function main() {
  const existing = (await api('GET', '/api/tasks')).tasks || [];
  const seenUnits = new Set(existing.map((t) => (t.prompt || '') + ' ' + (t.schedule_value || '')));

  let created = 0, skipped = 0, failed = 0;
  for (const a of AUTOMATIONS) {
    const prompt = promptFor(a);
    // dedupe on the unit name already present in any existing prompt
    if (existing.some((t) => (t.prompt || '').includes(a.unit))) {
      console.log(`skip   ${a.slug} (already present)`);
      skipped++;
      continue;
    }
    const createdTask = await api('POST', '/api/tasks', {
      prompt,
      schedule_type: a.type,
      schedule_value: a.value,
      context_mode: 'isolated',
    });
    if (!createdTask.id) {
      console.log(`FAIL   ${a.slug}: ${JSON.stringify(createdTask).slice(0, 200)}`);
      failed++;
      continue;
    }
    const paused = await api('PATCH', `/api/tasks/${createdTask.id}`, { status: 'paused' });
    console.log(`import ${a.slug}  ->  ${a.type} ${a.value}  (paused)`);
    created++;
  }
  console.log(`\nDone: ${created} created (paused), ${skipped} skipped, ${failed} failed.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
