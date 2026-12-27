/**
 * Taskmaster skills host.
 *
 * Taskmaster is tool-free, so the host reads the user skills catalog
 * (data/skills/<name>/SKILL.md — orders of operations, one folder per skill)
 * and injects a compact index plus the full steps of the skills most relevant
 * to the current goal. Taskmaster can return `"skills":[...]` in any pass to
 * save a new reusable skill learned from past work; they are written back to
 * the same catalog for future runs (existing skills are never overwritten).
 */
import fs from 'fs';
import path from 'path';

function skillsRoot(): string {
  return process.env.SKILLS_DIR || path.join(process.cwd(), 'data', 'skills');
}

interface SkillDoc {
  slug: string;
  name: string;
  description: string;
  body: string;
}

function parseFrontmatter(raw: string): { fields: Record<string, string>; body: string } | null {
  const m = raw.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  if (!m) return null;
  const fields: Record<string, string> = {};
  for (const line of m[1].split('\n')) {
    const mm = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
    if (mm) {
      let v = mm[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      fields[mm[1]] = v;
    }
  }
  return { fields, body: (m[2] || '').trim() };
}

function loadCatalog(): SkillDoc[] {
  const root = skillsRoot();
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch { return []; }
  const out: SkillDoc[] = [];
  for (const slug of dirs) {
    try {
      const file = path.join(root, slug, 'SKILL.md');
      if (!fs.existsSync(file)) continue;
      const parsed = parseFrontmatter(fs.readFileSync(file, 'utf8'));
      if (!parsed) continue;
      const name = parsed.fields.name || slug;
      if (!parsed.fields.description && !parsed.body) continue;
      out.push({ slug, name, description: parsed.fields.description || '', body: parsed.body });
    } catch { /* skip unreadable skill */ }
  }
  return out;
}

function tokenize(text: string): Set<string> {
  const stop = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'you', 'are', 'not', 'have', 'will', 'should', 'must', 'task', 'tasks', 'work', 'goal', 'project', 'using', 'use', 'all', 'any', 'when', 'then', 'than', 'them', 'they', 'their', 'about', 'over', 'under', 'make', 'made', 'only', 'also', 'each', 'every', 'what', 'which', 'where', 'how', 'can', 'may', 'one', 'two', 'per']);
  const out = new Set<string>();
  for (const t of String(text || '').toLowerCase().match(/[a-z0-9][a-z0-9_-]{3,}/g) || []) {
    if (!stop.has(t)) out.add(t);
  }
  return out;
}

export interface RenderedSkills {
  text: string;
  matched: string[];
}

/**
 * Render the skills block for Taskmaster: every skill's name+description as an
 * index, plus the full orders-of-operations for the best-matching skills.
 */
export function renderTaskmasterSkills(goalText: string, maxFull = 5): RenderedSkills {
  const catalog = loadCatalog();
  if (!catalog.length) return { text: '', matched: [] };
  const gt = tokenize(goalText);
  const scored = catalog.map((s) => {
    const st = tokenize(`${s.name} ${s.description} ${s.body}`);
    let score = 0;
    for (const t of gt) if (st.has(t)) score++;
    // Slight boost when the skill name appears verbatim in the goal text.
    if (s.name && goalText.toLowerCase().includes(s.name.toLowerCase())) score += 6;
    return { s, score };
  }).sort((a, b) => b.score - a.score);
  const matched = scored.filter((x) => x.score > 0).slice(0, maxFull).map((x) => x.s);
  const lines: string[] = [];
  lines.push('# Skills — orders of operations (consult before planning; ignore unrelated rules)');
  lines.push('Each skill below is a short checklist of how to do that kind of work. Use the ones that fit this goal; do NOT drag a skill\'s rules into a task that is not that kind of work.');
  lines.push('Available skills (name: description):');
  for (const s of catalog) {
    lines.push(`- ${s.name}: ${s.description.replace(/\s+/g, ' ').slice(0, 220)}`);
  }
  if (matched.length) {
    lines.push('');
    lines.push('Relevant skill — orders of operations:');
    for (const s of matched) {
      lines.push(`## ${s.name}`);
      lines.push(s.body.slice(0, 2200));
      lines.push('');
    }
  }
  lines.push('After planning or reassessing, you may return new reusable skills you learned from past work in an optional "skills" array: [{"name":"kebab-case","description":"when to use it","steps":["1. ...","2. ..."]}]. Only for a genuinely reusable order of operations; omit or [] when nothing new.');
  return { text: lines.join('\n'), matched: matched.map((m) => m.name) };
}

function slugify(name: string): string {
  return String(name || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

/**
 * Persist skills Taskmaster proposed (`{name, description, steps|orders|body}`).
 * Existing skill folders are never overwritten (curated skills stay intact).
 * Returns the slugs created.
 */
export function saveTaskmasterSkills(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const root = skillsRoot();
  const created: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, any>;
    const slug = slugify(String(o.name || ''));
    if (!slug) continue;
    const desc = String(o.description || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 400);
    let body = '';
    const steps = o.steps ?? o.orders ?? o.orders_of_operations ?? o.operations;
    if (Array.isArray(steps)) {
      body = steps.map((s: any, i: number) => `${i + 1}. ${String(s || '').trim()}`).filter((l: string) => l.length > 3).join('\n');
    } else if (typeof steps === 'string') {
      body = steps.trim();
    } else if (typeof o.body === 'string') {
      body = o.body.trim();
    }
    if (!body) continue;
    const dir = path.join(root, slug);
    if (fs.existsSync(dir)) continue; // don't clobber curated/existing skills
    try {
      fs.mkdirSync(dir, { recursive: true });
      const md = `---\nname: ${slug}\ndescription: "${desc.replace(/"/g, '\\"')}"\n---\n\n## When to use\n\n${desc || 'Use when this order of operations fits the task.'}\n\n## Steps\n\n${body}\n`;
      fs.writeFileSync(path.join(dir, 'SKILL.md'), md, 'utf8');
      created.push(slug);
    } catch { /* best effort */ }
  }
  return created;
}
