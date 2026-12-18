import { CronExpressionParser } from 'cron-parser';
import fs from 'fs';
import path from 'path';

import { ASSISTANT_NAME, SCHEDULER_POLL_INTERVAL, TIMEZONE, TRIGGER_PATTERN, WORKSPACE_ROOT } from './config.js';
import {
  getAllTasks,
  getDueTasks,
  getTaskById,
  getWorkTask,
  getWorkTasks,
  hasTaskRunSince,
  listCalendarEvents,
  logTaskRun,
  pruneTaskRunLogs,
  setActivePlan,
  storeMessage,
  updateProject,
  updateTaskAfterRun,
  updateWorkTask,
} from './db.js';
import { syncTaskLoopTask } from './task-loop.js';
import { resolveGroupFolderPath, type RegisteredGroup } from './group-folder.js';
import { isChatLocked } from './chat-lock.js';
import { logger } from './logger.js';
import { ScheduledTask } from './types.js';

/**
 * Compute the next run time for a recurring task, anchored to the
 * task's scheduled time rather than Date.now() to prevent cumulative
 * drift on interval-based tasks.
 *
 * Co-authored-by: @community-pr-601
 */
/**
 * Parse a relative-duration schedule_value the HOST computes against now, so
 * the model never does timestamp arithmetic. Granite (iris) was shifting
 * digits between hour and minute — "2 minutes" from 11:10 → 13:12, not
 * 11:12 — and its "time-tool check" was a no-op (same source/target TZ) that
 * rubber-stamped the wrong value. With a duration, the model just transcribes
 * "2 minutes" → "PT2M"; the host adds it to Date.now().
 *
 * Accepted forms:
 *   - ISO-8601 duration: "PT2M", "PT1H30M", "P1D", "PT45S" (and combinations)
 *   - "+<ms>": "+120000" (same convention as the `interval` type)
 * Returns the duration in ms, or null if `value` is an absolute timestamp.
 */
export function parseRelativeDuration(value: string): number | null {
  const v = String(value ?? '').trim();
  if (v.startsWith('+')) {
    const ms = parseInt(v.slice(1), 10);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  const m =
    /^P(?!$)(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v);
  if (!m) return null;
  const [, Y, Mo, W, D, H, Mi, S] = m;
  const ms =
    (Y ? parseInt(Y, 10) * 365 * 86_400_000 : 0) +
    (Mo ? parseInt(Mo, 10) * 30 * 86_400_000 : 0) +
    (W ? parseInt(W, 10) * 7 * 86_400_000 : 0) +
    (D ? parseInt(D, 10) * 86_400_000 : 0) +
    (H ? parseInt(H, 10) * 3_600_000 : 0) +
    (Mi ? parseInt(Mi, 10) * 60_000 : 0) +
    (S ? parseInt(S, 10) * 1_000 : 0);
  return ms > 0 ? ms : null;
}

export function computeNextRun(task: ScheduledTask): string | null {
  if (task.schedule_type === 'once') {
    // After the task has run at least once, there is no next run — return null
    // so updateTaskAfterRun marks it completed. On the initial creation call
    // (task.last_run is null), compute next_run. For a relative duration
    // (PT2M / +120000) the host adds it to now; for an absolute local
    // timestamp it converts to a UTC ISO string so getDueTasks' `next_run <=
    // now` comparison (which uses new Date().toISOString() = UTC) works.
    if (task.last_run) return null;
    if (!task.schedule_value) return null;
    const relMs = parseRelativeDuration(task.schedule_value);
    if (relMs !== null) {
      return new Date(Date.now() + relMs).toISOString();
    }
    const d = new Date(task.schedule_value);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }

  const now = Date.now();

  if (task.schedule_type === 'cron') {
    const interval = CronExpressionParser.parse(task.schedule_value, {
      tz: TIMEZONE,
    });
    return interval.next().toISOString();
  }

  if (task.schedule_type === 'interval') {
    const ms = parseInt(task.schedule_value, 10);
    if (!ms || ms <= 0) {
      // Guard against malformed interval that would cause an infinite loop
      logger.warn(
        { taskId: task.id, value: task.schedule_value },
        'Invalid interval value',
      );
      return new Date(now + 60_000).toISOString();
    }
    // Guard against null/invalid next_run — fall back to now + interval
    const anchor = task.next_run ? new Date(task.next_run).getTime() : NaN;
    if (isNaN(anchor)) {
      logger.warn(
        { taskId: task.id, next_run: task.next_run },
        'Null or invalid next_run for interval task, falling back to now + interval',
      );
      return new Date(now + ms).toISOString();
    }
    // Anchor to the scheduled time, not now, to prevent drift.
    // Skip past any missed intervals so we always land in the future.
    let next = anchor + ms;
    while (next <= now) {
      next += ms;
    }
    return new Date(next).toISOString();
  }

  return null;
}

/**
 * Minimal scheduler queue interface. The scheduler no longer runs agents — it
 * only injects the task prompt into the chat as a regular message and pokes the
 * normal message queue. enqueueMessageCheck asks the host to run a message-pickup
 * pass for a chat so the injected prompt is processed immediately rather than
 * waiting for the next poll tick.
 */
export interface SchedulerQueue {
  enqueueMessageCheck(jid: string): void;
}

export interface SchedulerDependencies {
  registeredGroups: () => Record<string, RegisteredGroup>;
  queue: SchedulerQueue;
}

/**
 * Build a real-world context block for Iris digest tasks: current local time,
 * the user's bio/habits (USER_BIO.md), calendar events around now, active work
 * tasks, and the weather forecast (keyless wttr.in, only if the bio names a
 * location). Injected into the prompt so the digest is grounded in real data
 * rather than invented.
 */
export async function buildDigestContext(span = 'hourly'): Promise<string> {
  const lines: string[] = [];
  const now = new Date();
  lines.push(`Current local time: ${now.toLocaleString('en-US', { timeZone: TIMEZONE })} (timezone ${TIMEZONE})`);
  // Email window in UTC. read_emails compares `since`/`before` (ISO 8601)
  // against each email's Date, which the providers return in UTC. Baking the
  // exact UTC bounds here so the agent passes them verbatim — otherwise it
  // derives "last hour" from the local-time string above and tags it with a
  // trailing Z without converting, producing a window offset by the timezone
  // that excludes the very emails it should include.
  const winMs = span === 'hourly' ? 3600_000 : span === 'daily' ? 24 * 3600_000 : 7 * 24 * 3600_000;
  const sinceIso = new Date(now.getTime() - winMs).toISOString();
  const beforeIso = now.toISOString();
  lines.push(`Email window (UTC): since ${sinceIso} before ${beforeIso}`);

  // User bio / habits
  let bio = '';
  try {
    const bioPath = path.join(
      WORKSPACE_ROOT.replace(/^~(?=\/|$)/, process.env.HOME ?? ''),
      'USER_BIO.md',
    );
    bio = fs.readFileSync(bioPath, 'utf-8').trim();
  } catch { /* no bio file */ }
  if (bio) lines.push(`\nUser bio / habits:\n${bio}`);

  // Calendar events: recent past (6h) → near future (48h)
  try {
    const since = new Date(now.getTime() - 6 * 3600_000).toISOString();
    const until = new Date(now.getTime() + 48 * 3600_000).toISOString();
    const events = listCalendarEvents({ start: since, end: until });
    if (events.length) {
      const ev = events.slice(0, 25)
        .map(e => `- ${e.start_time} → ${e.end_time || '?'}: ${e.title}${e.location ? ' @ ' + e.location : ''}`)
        .join('\n');
      lines.push(`\nCalendar events (last 6h → next 48h):\n${ev}`);
    } else {
      lines.push('\nCalendar events (last 6h → next 48h): none');
    }
  } catch (err) { lines.push(`\nCalendar events: unavailable (${String((err as any)?.message ?? err)})`); }

  // Active work tasks
  try {
    const tasks = getWorkTasks().filter(t => t.status !== 'completed');
    if (tasks.length) {
      const ts = tasks.slice(0, 25)
        .map(t => `- [${t.status || 'todo'}] ${t.title}${t.project_id ? ' (project ' + t.project_id + ')' : ''}`)
        .join('\n');
      lines.push(`\nActive work tasks:\n${ts}`);
    } else {
      lines.push('\nActive work tasks: none');
    }
  } catch (err) { lines.push(`\nActive work tasks: unavailable (${String((err as any)?.message ?? err)})`); }

  // Weather via keyless wttr.in, only if the bio names a location
  const parts = await fetchWeatherLines(bio, now);
  if (parts.length) lines.push(`\nWeather (${bio.match(/^Location:\s*(.+)$/m)?.[1]?.replace(/#.*$/, '').trim()}):\n${parts.join('\n')}`);

  // "Look Out For" — free-text notes the user maintains from the digest panel
  // (LOOK_OUT_FOR.md in the workspace root): things they're watching for (a
  // specific event, a pending reply, a package). Fed into INPUT so Iris can
  // compare each item against the calendar/tasks/emails/weather above and flag
  // matches at the top of the digest. The verbatim note is ALSO appended to the
  // published digest by the agent-runner (## 👀 Look Out For) — this INPUT copy
  // is for match-detection, the appended copy is for display.
  try {
    const lookoutPath = path.join(
      WORKSPACE_ROOT.replace(/^~(?=\/|$)/, process.env.HOME ?? ''),
      'LOOK_OUT_FOR.md',
    );
    const lookout = fs.existsSync(lookoutPath)
      ? fs.readFileSync(lookoutPath, 'utf-8').trim()
      : '';
    lines.push(
      lookout
        ? `\nLook Out For (things the user is watching for — flag any match in the digest):\n${lookout}`
        : '\nLook Out For: none',
    );
  } catch { /* no lookout file */ }

  return lines.join('\n');
}

/**
 * Weather via keyless wttr.in, only if the bio names a location. Returns the
 * rendered parts ("Now: …" / "Next hours: …"), empty when there is no location
 * or the fetch fails. Shared by buildDigestContext (prompt INPUT) and
 * buildDeterministicDigest (digest weather block) so both show the same data.
 */
async function fetchWeatherLines(bio: string, now: Date): Promise<string[]> {
  const locMatch = bio.match(/^Location:\s*(.+)$/m);
  const loc = locMatch?.[1]?.replace(/#.*$/, '').trim();
  if (!loc) return [];
  try {
    const r = await fetch(`https://wttr.in/${encodeURIComponent(loc)}?format=j1`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return [];
    const w = (await r.json()) as any;
    const parts: string[] = [];
    const cur = w.current_condition?.[0];
    if (cur) parts.push(`Now: ${cur.temp_C}°C, ${(cur.weatherDesc?.[0]?.value || '').trim()}, humidity ${cur.humidity}%`);
    const allHours: any[] = (w.weather || []).flatMap((d: any) => d.hourly || []);
    const curHour = now.getHours();
    let idx = allHours.findIndex(h => Math.floor(parseInt(h.time, 10) / 100) >= curHour);
    if (idx < 0) idx = 0;
    const next = allHours.slice(idx, idx + 3);
    if (next.length) {
      const peak = next.reduce((a, b) => (parseInt(b.tempC, 10) > parseInt(a.tempC, 10) ? b : a));
      const hh = (t: string) => String(parseInt(t, 10) / 100).padStart(2, '0') + ':00';
      const rain = next.find(h => parseInt(h.chanceofrain, 10) > 40);
      parts.push(
        `Next hours: ${next.map(h => `${hh(h.time)} ${h.tempC}°C`).join(', ')}` +
        (parseInt(peak.tempC, 10) >= 28 ? ` — peaks at ${peak.tempC}°C around ${hh(peak.time)}` : '') +
        (rain ? ` — rain ${rain.chanceofrain}% around ${hh(rain.time)}` : ''),
      );
    }
    return parts;
  } catch { return []; }
}

/**
 * Build the digest JSON deterministically from real data — no LLM anywhere.
 * Same sources buildDigestContext feeds the model (read_emails, calendar,
 * work tasks, wttr.in weather, LOOK_OUT_FOR.md), but assembled by code into
 * the exact shape the dashboard digest panel renders. A block with no data
 * gets its empty-state value; nothing is ever invented.
 */
export async function buildDeterministicDigest(
  span: 'hourly' | 'daily' | 'weekly',
  readEmails: (args: any) => Promise<any>,
): Promise<Record<string, any>> {
  const now = new Date();
  const winMs = span === 'hourly' ? 3600_000 : span === 'daily' ? 24 * 3600_000 : 7 * 24 * 3600_000;
  const sinceIso = new Date(now.getTime() - winMs).toISOString();
  const beforeIso = now.toISOString();

  // ── Emails (the same read_emails the agents use) ─────────────────────────
  let emailItems: string[] = [];
  let emailFailed = false;
  try {
    const res = await readEmails({ since: sinceIso, before: beforeIso, limit: 200, preview_only: true });
    if (res?.ok && Array.isArray(res.emails)) {
      const cap = span === 'hourly' ? 10 : span === 'daily' ? 20 : 25;
      emailItems = res.emails.slice(0, cap).map((e: any) => {
        const base = `From: ${e.from || '?'}: ${e.subject || '(no subject)'}`;
        const t = new Date(e.date).getTime();
        return Number.isNaN(t)
          ? base
          : `${base} (${new Date(t).toLocaleString('en-US', { timeZone: TIMEZONE })})`;
      });
    } else {
      emailFailed = true;
      emailItems = [`Email unavailable: ${String(res?.error || 'fetch failed')}`];
    }
  } catch (err: any) {
    emailFailed = true;
    emailItems = [`Email unavailable: ${String(err?.message ?? err)}`];
  }
  const nEmails = emailFailed ? 0 : emailItems.length;
  const inboxItems = emailFailed
    ? emailItems
    : (nEmails ? emailItems : ['No new mail.']);

  // ── Calendar ──────────────────────────────────────────────────────────────
  let calItems: string[] = [];
  try {
    const start = span === 'hourly'
      ? now.toISOString()
      : span === 'daily'
        ? new Date(now.getTime() - 6 * 3600_000).toISOString()
        : new Date(now.getTime() - winMs).toISOString();
    const end = span === 'hourly'
      ? new Date(now.getTime() + 2 * 3600_000).toISOString()
      : span === 'daily'
        ? new Date(now.getTime() + 48 * 3600_000).toISOString()
        : new Date(now.getTime() + winMs).toISOString();
    calItems = listCalendarEvents({ start, end }).slice(0, 25)
      .map(e => `${e.start_time} → ${e.end_time || '?'}: ${e.title}${e.location ? ' @ ' + e.location : ''}`);
  } catch { calItems = []; }
  const nCal = calItems.length;
  const calBlock = nCal
    ? calItems
    : [span === 'hourly' ? 'Nothing in the next 2 hours.' : span === 'daily' ? 'Nothing on the calendar today.' : 'Nothing on the calendar this week.'];

  // ── Active work tasks ─────────────────────────────────────────────────────
  let taskItems: string[] = [];
  try {
    taskItems = getWorkTasks().filter(t => t.status !== 'completed').slice(0, 25)
      .map(t => `[${t.status || 'todo'}] ${t.title}${t.project_id ? ' (project ' + t.project_id + ')' : ''}`);
  } catch { taskItems = []; }
  const nTasks = taskItems.length;
  const taskBlock = nTasks ? taskItems : ['No active tasks.'];

  // ── Weather (only if the bio names a location) ─────────────────────────────
  let bio = '';
  try {
    const bioPath = path.join(
      WORKSPACE_ROOT.replace(/^~(?=\/|$)/, process.env.HOME ?? ''),
      'USER_BIO.md',
    );
    bio = fs.readFileSync(bioPath, 'utf-8').trim();
  } catch { /* no bio file */ }
  const weatherLines = await fetchWeatherLines(bio, now);
  const weatherText = weatherLines.join('\n');

  // ── Look Out For: substring match against real data ────────────────────────
  const alerts: string[] = [];
  try {
    const lookoutPath = path.join(
      WORKSPACE_ROOT.replace(/^~(?=\/|$)/, process.env.HOME ?? ''),
      'LOOK_OUT_FOR.md',
    );
    const lookout = fs.existsSync(lookoutPath)
      ? fs.readFileSync(lookoutPath, 'utf-8').trim()
      : '';
    for (const item of lookout.split('\n').map(l => l.trim()).filter(Boolean)) {
      const needles = [...emailItems, ...calItems, ...taskItems, weatherText]
        .find(s => s.toLowerCase().includes(item.toLowerCase()));
      if (needles) alerts.push(`${item} - matched by ${needles}`);
    }
  } catch { /* no lookout file */ }

  // ── Title ──────────────────────────────────────────────────────────────────
  const dateStr = now.toLocaleDateString('en-CA', { timeZone: TIMEZONE }); // YYYY-MM-DD
  const timeStr = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TIMEZONE });
  const title = span === 'hourly'
    ? `${dateStr} ${timeStr}`
    : span === 'daily'
      ? dateStr
      : `Week of ${new Date(now.getTime() - winMs).toLocaleDateString('en-CA', { timeZone: TIMEZONE })}`;

  // ── Summary (templated, grounded) ─────────────────────────────────────────
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  let summary = '';
  let review = '';
  let tomorrow = '';
  if (span === 'hourly') {
    const bits: string[] = [];
    if (nEmails) bits.push(`${plural(nEmails, 'new email')} this hour.`);
    if (nCal) bits.push(`${plural(nCal, 'calendar event')} in the next 2 hours.`);
    summary = bits.length ? bits.join(' ') : 'Quiet hour — no new email.';
  } else if (span === 'daily') {
    const bits: string[] = [];
    if (emailFailed) bits.push('Email is unavailable.');
    else if (nEmails) bits.push(`${plural(nEmails, 'email')} since yesterday.`);
    else bits.push('The inbox is quiet.');
    if (nCal) bits.push(`${plural(nCal, 'calendar event')} today.`);
    if (nTasks) bits.push(`${plural(nTasks, 'active task')}.`);
    summary = `Good morning. ${bits.join(' ')}`;
    review = (nEmails || nCal || nTasks)
      ? `${emailFailed ? 'Email unavailable' : plural(nEmails, 'email')}, ${plural(nCal, 'calendar event')}, ${plural(nTasks, 'active task')}.`
      : '';
    const tomorrowEvents = calItems.filter(e => {
      const t = new Date(e.split(' → ')[0]).getTime();
      const tomorrow = new Date(now.getTime() + 24 * 3600_000).toLocaleDateString('en-CA', { timeZone: TIMEZONE });
      return !Number.isNaN(t) && new Date(t).toLocaleDateString('en-CA', { timeZone: TIMEZONE }) === tomorrow;
    });
    if (tomorrowEvents.length) {
      const titles = tomorrowEvents.map(e => e.split(': ').slice(1).join(': '));
      tomorrow = `Tomorrow: ${titles.join(', ')}.`;
    }
  } else {
    const bits: string[] = [];
    if (nEmails) bits.push(`${plural(nEmails, 'email')} this week.`);
    else bits.push('A quiet week — no new email.');
    if (nCal) bits.push(`${plural(nCal, 'calendar event')}.`);
    if (nTasks) bits.push(`${plural(nTasks, 'active task')}.`);
    summary = bits.join(' ');
    review = (nEmails || nCal || nTasks)
      ? `${emailFailed ? 'Email unavailable' : plural(nEmails, 'email')}, ${plural(nCal, 'calendar event')}, ${plural(nTasks, 'active task')}.`
      : '';
  }

  const inboxLabel = span === 'weekly' ? 'Email Activity' : 'Recent Emails';
  const tasksLabel = span === 'weekly' ? 'Tasks' : 'Active Tasks';
  const blocks: Record<string, any>[] = [];
  if (span !== 'hourly') {
    blocks.push({ icon: 'review', label: span === 'daily' ? 'Day in Review' : 'Week in Review', type: 'prose', text: review });
  }
  blocks.push({ icon: 'inbox', label: inboxLabel, type: 'list', items: inboxItems });
  blocks.push({ icon: 'calendar', label: 'Calendar', type: 'list', items: calBlock });
  blocks.push({ icon: 'tasks', label: tasksLabel, type: 'list', items: taskBlock });
  blocks.push({ icon: 'weather', label: 'Weather', type: 'prose', text: weatherText });
  if (span === 'daily') {
    blocks.push({ icon: 'tomorrow', label: 'Tomorrow', type: 'prose', text: tomorrow });
  }
  blocks.push({ icon: 'nudge', label: 'Nudge', type: 'prose', text: '' });

  const digest: Record<string, any> = {
    title,
    summary,
    alerts,
    blocks,
  };
  if (span === 'hourly') {
    digest.actionable_tasks = [];
    digest.actionable_events = [];
  }
  return digest;
}

async function runTask(
  task: ScheduledTask,
  deps: SchedulerDependencies,
): Promise<void> {
  const startTime = Date.now();
  logger.info({ taskId: task.id }, 'Injecting scheduled task prompt into chat');
  // Record the ATTEMPT. Without this row a run that never completes is
  // indistinguishable from one that never started (an empty queue is not
  // evidence of success). The result row below records the outcome.
  logTaskRun({
    task_id: task.id,
    run_at: new Date(startTime).toISOString(),
    duration_ms: 0,
    status: 'started',
    result: null,
    error: null,
  });
  let failure: string | null = null;

  // TASK automation (kind='task'): the prompt is a work-task id. Re-arm that
  // task and start the task loop for its project so the task runs on schedule
  // (e.g. every night), exactly like a manual task-loop start.
  if (task.kind === 'task') {
    try {
      const workTaskId = String(task.prompt || '').trim().replace(/^task:/i, '').trim();
      const wt = getWorkTask(workTaskId);
      if (!wt) {
        failure = `task automation: work task "${workTaskId}" not found`;
      } else {
        updateWorkTask(wt.id, { status: 'pending', attempts: 0, deferred: 0, completion_evidence: '' });
        if (wt.project_id) {
          setActivePlan(wt.project_id);
          updateProject(wt.project_id, { loop_enabled: 1, loop_armed_at: null });
        }
        syncTaskLoopTask();
        logger.info({ taskId: task.id, workTaskId: wt.id }, 'Task automation fired — work task re-armed, task loop started');
      }
    } catch (err: any) {
      failure = `task automation failed: ${String(err?.message ?? err)}`;
    }
    logTaskRun({
      task_id: task.id,
      run_at: new Date().toISOString(),
      duration_ms: Date.now() - startTime,
      status: failure ? 'error' : 'success',
      result: failure ? null : 'Task automation fired — task loop started',
      error: failure,
    });
    const nextRun = computeNextRun(task);
    if (task.schedule_type === 'once') {
      updateTaskAfterRun(task.id, null, 'Task automation fired');
    } else {
      updateTaskAfterRun(task.id, nextRun, 'Task automation fired');
    }
    return;
  }

  // Heartbeat tasks bake the group's HEARTBEAT.md instructions into the prompt
  // so the agent acts on them immediately — no file-read tool call needed.
  let prompt = task.prompt;
  if (task.id.startsWith('heartbeat-')) {
    try {
      const dir = resolveGroupFolderPath(task.group_folder || 'owner');
      const heartbeat = fs.readFileSync(`${dir}/HEARTBEAT.md`, 'utf-8').trim();
      if (heartbeat) {
        prompt = `[HEARTBEAT] Execute the following instructions:\n\n---\n${heartbeat}\n---\n\nBe efficient and concise.`;
      }
    } catch {
      // No HEARTBEAT.md — use the prompt as-is.
    }
  }

  // Iris digest tasks get a real-world context block (current time, the user's
  // bio/habits, today's calendar, active work tasks, and the weather forecast)
  // prepended so the model writes a GROUNDED digest from real data instead of
  // inventing plausible-but-fake tasks/meetings ("prepare meeting agenda for
  // 10 AM sync" with nothing on the calendar).
  if (task.id.startsWith('iris-digest-')) {
    try {
      const span = task.id.replace('iris-digest-', '');
      const ctx = await buildDigestContext(span);
      if (ctx) prompt = `${ctx}\n\n---\n\n${prompt}`;
    } catch (err) {
      logger.warn({ taskId: task.id, err }, 'Failed to build digest context');
    }
  }

  // Two firing modes, keyed off task.kind:
  //
  // 1. AUTOMATION (default): a call to action. The prompt is injected on the
  //    bot's inbound side — idea='scheduled' (hidden from the chat view) +
  //    enqueueMessageCheck — so processOwnerMessages → getMessagesSince picks
  //    it up and the seat runs it, exactly like a user message. Heartbeat
  //    tasks are automations too (their ids start with 'heartbeat-').
  //
  // 2. ALARM: a notification posted to the user. Stored with
  //    is_bot_message=true + idea='' so it shows in the dashboard but the
  //    message loop (is_bot_message=0 filter) never routes it to the seat.
  const isAutomation = task.kind !== 'alarm';

  if (isAutomation) {
    const group = Object.values(deps.registeredGroups()).find(
      (g) => g.folder === (task.group_folder || 'owner'),
    );
    const content =
      group?.requiresTrigger && !TRIGGER_PATTERN.test(prompt)
        ? `@${ASSISTANT_NAME} ${prompt}`
        : prompt;
    try {
      storeMessage({
        id: `automation-${task.id}-${Date.now()}`,
        chat_jid: task.chat_jid,
        sender: 'automation',
        sender_name: 'Automation',
        content,
        timestamp: new Date().toISOString(),
        is_from_me: true,
        is_bot_message: false,
        // Hidden from the chat view (getMessagesForDashboard excludes non-empty
        // idea); processOwnerMessages picks it up via getMessagesSince, whose
        // default filter includes idea='scheduled' (see db.ts).
        idea: 'scheduled',
      });
    } catch (err) {
      failure = `Automation chat message not stored: ${String((err as any)?.message ?? err)}`;
      logger.warn({ taskId: task.id, err }, 'Failed to store Automation chat message');
    }
    // Poke the message queue so the seat runs the instructions now.
    deps.queue.enqueueMessageCheck(task.chat_jid);
  } else {
    try {
      storeMessage({
        id: `automation-${task.id}-${Date.now()}`,
        chat_jid: task.chat_jid,
        sender: 'automation',
        sender_name: '⏰ Alarm',
        content: `⏰ ${prompt}`,
        timestamp: new Date().toISOString(),
        is_from_me: false,
        // is_bot_message=true so the message loop (getNewMessages /
        // getMessagesSince, both filter is_bot_message=0) NEVER routes this to
        // the seat — it's a display-only notification, not an
        // instruction to execute.
        is_bot_message: true,
        // idea='' so getMessagesForDashboard shows it in the chat view.
        idea: '',
      });
      logger.info({ taskId: task.id }, 'Alarm fired directly into chat');
    } catch (err) {
      failure = `Alarm chat message not stored: ${String((err as any)?.message ?? err)}`;
      logger.warn({ taskId: task.id, err }, 'Failed to store reminder chat message');
    }
    // No enqueueMessageCheck — the message is the notification, not a prompt
    // for the seat. is_bot_message=true keeps the loop off it.
  }

  logTaskRun({
    task_id: task.id,
    run_at: new Date().toISOString(),
    duration_ms: Date.now() - startTime,
    status: failure ? 'error' : 'success',
    result: failure ? null : (isAutomation ? 'Prompt injected into chat' : 'Alarm fired into chat'),
    error: failure,
  });

  const nextRun = computeNextRun(task);

  // One-time tasks persist as 'completed' (next_run=null → updateTaskAfterRun
  // sets status='completed') so fired timer reminders stay visible in the
  // reminders list instead of vanishing. Recurring tasks recompute next_run.
  if (task.schedule_type === 'once') {
    updateTaskAfterRun(task.id, null, 'Alarm fired into chat');
    logger.info({ taskId: task.id }, 'One-time alarm fired and marked completed');
  } else {
    updateTaskAfterRun(task.id, nextRun, 'Alarm fired into chat');
  }
}

/**
 * Run an Iris digest task immediately (manual "Generate" from the digest
 * panel). Reuses runTask, which prepends buildDigestContext — so a manual
 * digest gets the SAME grounding as a scheduled one: real calendar + work
 * tasks + bio + weather + notes pulled from the DB (not Iris's own tools,
 * which fail when the calendar provider isn't configured). The prompt is
 * injected into the owner chat and the seat routes it to Iris.
 *
 * runTask reschedules a cron task to computeNextRun (the next cron time
 * after now) — which is exactly where it was headed anyway, so a manual run
 * neither skips nor duplicates the next scheduled one.
 */
export async function runDigestNow(
  span: string,
  deps: SchedulerDependencies,
): Promise<{ ok: boolean; error?: string }> {
  if (!['hourly', 'daily', 'weekly'].includes(span)) {
    return { ok: false, error: `invalid span: ${span}` };
  }
  const id = `iris-digest-${span}`;
  const task = getTaskById(id);
  if (!task || task.status !== 'active') {
    return { ok: false, error: `no active ${id} task` };
  }
  await runTask(task, deps);
  return { ok: true };
}

let schedulerRunning = false;

export function startSchedulerLoop(deps: SchedulerDependencies): void {
  if (schedulerRunning) {
    logger.debug('Scheduler loop already running, skipping duplicate start');
    return;
  }
  schedulerRunning = true;
  logger.info('Scheduler loop started');

  // Absence inventory: a scheduled task that was supposed to fire and did not
  // must be visible. An empty queue is not evidence of success. Runs after the
  // due-task pass so a task that fires late is not reported as missed — the
  // started row it writes satisfies hasTaskRunSince().
  const MISSED_GRACE_MS = 15 * 60 * 1000;
  const checkMissedRuns = (): void => {
    try {
      const now = Date.now();
      for (const t of getAllTasks()) {
        if (t.status !== 'active' || !t.next_run) continue;
        const due = Date.parse(t.next_run);
        if (!Number.isFinite(due) || due > now - MISSED_GRACE_MS) continue;
        if (hasTaskRunSince(t.id, t.next_run)) continue; // it ran (or started)
        logTaskRun({
          task_id: t.id,
          run_at: new Date().toISOString(),
          duration_ms: 0,
          status: 'missed',
          result: null,
          error: `expected to fire at ${t.next_run}`,
        });
        logger.warn({ taskId: t.id, nextRun: t.next_run }, 'Scheduled task missed its expected run');
      }
    } catch (err) {
      logger.warn({ err }, 'missed-run inventory failed');
    }
  };

  const loop = async () => {
    try {
      // A heavy job (training loop, bug-fix loop, Alpha Stack analysis) holds
      // the chat seat while it runs. Pause all scheduled tasks so they don't
      // contend for the model/GPU — they resume once the lock clears.
      if (isChatLocked()) {
        setTimeout(loop, SCHEDULER_POLL_INTERVAL);
        return;
      }
      // Prune task-run logs every loop tick (cheap; getDueTasks runs frequently).
      const dueTasks = getDueTasks();
      if (dueTasks.length > 0) {
        logger.info({ count: dueTasks.length }, 'Found due tasks');
      }

      for (const task of dueTasks) {
        // Re-check task status in case it was paused/cancelled
        const currentTask = getTaskById(task.id);
        if (!currentTask || currentTask.status !== 'active') {
          continue;
        }
        // Iris digest tasks are fired directly by the host's checkDigestsDue()
        // (direct Iris spawn → /api/summaries), NOT injected into the chat. The
        // scheduled_tasks rows still exist for visibility + cron editing in the
        // Sched UI; skip them here so they can't double-fire through the chat.
        if (task.id.startsWith('iris-digest-')) {
          // Still advance next_run so getDueTasks doesn't keep returning them.
          try {
            const nextRun = computeNextRun(currentTask);
            if (nextRun) updateTaskAfterRun(task.id, nextRun, 'skipped (fired by checkDigestsDue)');
          } catch { /* ignore */ }
          continue;
        }

        // Sentry scans likewise: the host's checkSentryDue() (src/index.ts)
        // fires the peek/deep scans directly as background sentry spawns. The
        // rows exist for visibility + cron editing; skip to avoid double-fire.
        if (task.id.startsWith('sentry-')) {
          try {
            const nextRun = computeNextRun(currentTask);
            if (nextRun) updateTaskAfterRun(task.id, nextRun, 'skipped (fired by checkSentryDue)');
          } catch { /* ignore */ }
          continue;
        }

        void runTask(currentTask, deps);
      }

      checkMissedRuns();
    } catch (err) {
      logger.error({ err }, 'Error in scheduler loop');
    }

    setTimeout(loop, SCHEDULER_POLL_INTERVAL);
  };

  // Periodic housekeeping: prune task-run logs every 12 hours.
  setInterval(() => {
    try {
      const pruned = pruneTaskRunLogs(100);
      logger.info({ pruned }, 'Task logs pruned (12h cycle)');
    } catch (err) {
      logger.warn({ err }, 'Prune task logs failed');
    }
  }, 12 * 60 * 60 * 1000).unref();

  loop();
}

/** @internal - for tests only. */
export function _resetSchedulerLoopForTests(): void {
  schedulerRunning = false;
}