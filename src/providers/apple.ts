/**
 * macOS native Calendar.app integration via JXA/osascript.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
const pexecFile = promisify(execFile);
async function jxa(script: string, args: string[] = []): Promise<any> {
  const { stdout } = await pexecFile('osascript', ['-l', 'JavaScript', '-e', script, ...args], { timeout: 60000, maxBuffer: 8 * 1024 * 1024 });
  const text = String(stdout || '').trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}
const LIST_SCRIPT = `
ObjC.import('Foundation');
function run(argv) {
  const start = new Date(argv[0]); const end = new Date(argv[1]);
  const cal = Application('Calendar'); const out = [];
  for (const c of cal.calendars()) {
    let evs = []; try { evs = c.events(); } catch (e) { continue; }
    for (const ev of evs) {
      try {
        const s = ev.startDate(); const e = ev.endDate();
        if (s >= start && s <= end) out.push({
          title: ev.summary() || '', start: s.toISOString(), start_time: s.toISOString(),
          end: e ? e.toISOString() : s.toISOString(), end_time: e ? e.toISOString() : s.toISOString(),
          all_day: !!ev.alldayEvent(), location: ev.location() || '', description: ev.description() || '',
          calendar_source: 'apple', uid: ev.uid() || '', event_id: ev.uid() || '',
        });
      } catch (e) {}
    }
  }
  return JSON.stringify(out);
}`;
export async function appleCalendarList(startIso: string, endIso: string): Promise<any[]> {
  const r = await jxa(LIST_SCRIPT, [startIso, endIso]);
  return Array.isArray(r) ? r : [];
}
const CREATE_SCRIPT = `
function run(argv) {
  const p = JSON.parse(argv[0]); const cal = Application('Calendar'); const cals = cal.calendars();
  if (!cals.length) throw new Error('no calendars in Calendar.app');
  const c = cals[0]; const start = new Date(p.start); const end = p.end ? new Date(p.end) : new Date(start.getTime() + 3600000);
  const ev = cal.Event({ summary: p.title, startDate: start, endDate: end, alldayEvent: !!p.all_day, location: p.location || '', description: p.description || '' });
  c.events.push(ev);
  let uid = '';
  try { uid = c.events.whose({ summary: p.title }).first().uid(); } catch (e) { uid = p.uid || ('apple-' + Date.now()); }
  return JSON.stringify({ ok: true, uid: uid, event_id: uid });
}`;
export async function appleCalendarCreate(ev: any): Promise<any> { return jxa(CREATE_SCRIPT, [JSON.stringify(ev)]); }
const DELETE_SCRIPT = `
function run(argv) {
  const uid = argv[0]; const cal = Application('Calendar');
  for (const c of cal.calendars()) {
    let evs = []; try { evs = c.events(); } catch (e) { continue; }
    for (const ev of evs) { try { if (ev.uid() === uid) { ev.delete(); return JSON.stringify({ ok: true }); } } catch (e) {} }
  }
  return JSON.stringify({ ok: false, error: 'event not found' });
}`;
export async function appleCalendarDelete(uid: string): Promise<any> { try { return await jxa(DELETE_SCRIPT, [uid]); } catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; } }
const UPDATE_SCRIPT = `
function run(argv) {
  const p = JSON.parse(argv[0]); const cal = Application('Calendar');
  for (const c of cal.calendars()) {
    let evs = []; try { evs = c.events(); } catch (e) { continue; }
    for (const ev of evs) {
      try {
        if (ev.uid() !== p.uid) continue;
        if (p.title !== undefined) ev.summary = p.title;
        if (p.start) ev.startDate = new Date(p.start);
        if (p.end) ev.endDate = new Date(p.end);
        if (p.all_day !== undefined) ev.alldayEvent = !!p.all_day;
        if (p.location !== undefined) ev.location = p.location;
        if (p.description !== undefined) ev.description = p.description;
        return JSON.stringify({ ok: true, uid: p.uid });
      } catch (e) {}
    }
  }
  return JSON.stringify({ ok: false, error: 'event not found' });
}`;
export async function appleCalendarUpdate(ev: any): Promise<any> { try { return await jxa(UPDATE_SCRIPT, [JSON.stringify(ev)]); } catch (e: any) { return { ok: false, error: String(e?.message ?? e) }; } }
