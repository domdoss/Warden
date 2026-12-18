/**
 * Deep Research mode — a deterministic research pipeline, parallel to plan mode.
 *
 * Pipeline: clarify -> plan -> fan-out -> gap review -> write -> deliver.
 * One pipeline, three doors:
 *   - research mode (standalone): START -> runDeepResearch(query)
 *   - plan mode: a task whose DoD is "research report exists" runs the pipeline
 *     as its worker body (see task-loop.ts)
 *   - chat: `research X` / `deep research X` kicks it as a background job
 *
 * Model routing (consistent with automated plan mode: Vulkan plans, Atlas
 * executes):
 *   - planner / gap review / writer: Vulkan (the capable model)
 *   - researcher workers: Atlas (the fast model) — one shared instance, N
 *     logical workers, bounded by MAX_CONCURRENT. No N model loads.
 *
 * Output: WORKSPACE_ROOT/research/<slug>.md (+ per-subtopic notes under
 * <slug>/notes/), with inline [n] citations and a ## Sources list.
 */
import fs from 'fs';
import path from 'path';
import { logger } from './logger.js';
import { getRouterState, setRouterState } from './db.js';
import { OLLAMA_URL, WORKSPACE_ROOT } from './config.js';

export interface DeepResearchDeps {
  runWorker(prompt: string, model: string, opts?: { tools?: string[] }): Promise<{ content: string; exitCode: number | null }>;
  notify(text: string, senderName?: string): void;
}

let deps: DeepResearchDeps | null = null;
export function setDeepResearchDeps(d: DeepResearchDeps): void {
  deps = d;
}

export const RESEARCH_DIR = path.join(WORKSPACE_ROOT, 'research');
const STATE_FILE = path.join(RESEARCH_DIR, '.state.json');
const MAX_CONCURRENT = 3;

/** Trimmed research tool menu: web + browser fallback + note file. */
const RESEARCHER_TOOLS = [
  'WebSearch', 'WebFetch',
  'browser_navigate', 'browser_snapshot',
  'Read', 'Write', 'Bash',
];

export type DeepResearchPhase = 'idle' | 'planning' | 'researching' | 'gap_review' | 'writing' | 'done' | 'error';

export interface ResearchSubtopic {
  id: string;
  title: string;
  queries: string[];
}

export interface DeepResearchState {
  running: boolean;
  phase: DeepResearchPhase;
  query: string;
  slug: string;
  subtopics: ResearchSubtopic[];
  completed: string[];
  gapRound: number;
  reportPath: string | null;
  error: string | null;
  startedAt: number | null;
  finishedAt: number | null;
}

function freshState(): DeepResearchState {
  return {
    running: false,
    phase: 'idle',
    query: '',
    slug: '',
    subtopics: [],
    completed: [],
    gapRound: 0,
    reportPath: null,
    error: null,
    startedAt: null,
    finishedAt: null,
  };
}

export function slugify(s: string): string {
  const slug = String(s || 'research')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'research';
}

function ensureDir(): void {
  try { fs.mkdirSync(RESEARCH_DIR, { recursive: true }); } catch { /* best effort */ }
}

function readState(): DeepResearchState {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<DeepResearchState>;
    return { ...freshState(), ...parsed };
  } catch {
    return freshState();
  }
}

function writeState(s: DeepResearchState): void {
  ensureDir();
  try {
    const tmp = `${STATE_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf-8');
    fs.renameSync(tmp, STATE_FILE);
  } catch (err) {
    logger.warn({ err }, 'deep-research: state write failed');
  }
}

export function getDeepResearchStatus(): DeepResearchState {
  return readState();
}

export function isDeepResearchRunning(): boolean {
  return readState().running;
}

function cleanModel(v: string | undefined | null): string {
  return String(v || '').replace(/^local:/, '').trim();
}

/** Planner/gap/writer model — Vulkan (the capable model), with research overrides. */
function plannerModel(): string {
  return cleanModel(getRouterState('research:planner_model'))
    || cleanModel(getRouterState('vulkan:model'))
    || cleanModel(getRouterState('atlas:model'));
}

/** Researcher worker model — Atlas (the fast model), overridable. */
function researcherModel(): string {
  return cleanModel(getRouterState('research:model'))
    || cleanModel(getRouterState('atlas:model'))
    || cleanModel(getRouterState('vulkan:model'));
}

async function askLocal(
  model: string,
  system: string,
  user: string,
  opts?: { format?: string; timeoutMs?: number },
): Promise<string> {
  if (!model) throw new Error('deep-research: no model configured');
  const resp = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(opts?.timeoutMs ?? 10 * 60 * 1000),
    body: JSON.stringify({
      model,
      stream: false,
      ...(opts?.format ? { format: opts.format } : {}),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
  });
  if (!resp.ok) throw new Error(`deep-research: model ${model} HTTP ${resp.status}`);
  const data = (await resp.json()) as any;
  return String(data?.message?.content || '');
}

function parseJsonLoose(raw: string): any {
  const s = String(raw || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* fall through */ }
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try { return JSON.parse(fence[1].trim()); } catch { /* fall through */ }
  }
  const m = s.match(/\{[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]); } catch { /* fall through */ }
  }
  return null;
}

function parsePlan(raw: string, query: string): { title: string; subtopics: ResearchSubtopic[] } {
  const obj = parseJsonLoose(raw);
  const rawSubs = Array.isArray(obj?.subtopics) ? obj.subtopics : [];
  const subtopics: ResearchSubtopic[] = rawSubs
    .slice(0, 8)
    .map((s: any, i: number) => ({
      id: `s${i + 1}`,
      title: String(s?.title || s?.topic || `Subtopic ${i + 1}`).trim(),
      queries: Array.isArray(s?.queries)
        ? s.queries.map((q: any) => String(q || '').trim()).filter(Boolean).slice(0, 5)
        : [],
    }))
    .filter((s: ResearchSubtopic) => !!s.title);
  if (subtopics.length === 0) {
    subtopics.push({ id: 's1', title: query, queries: [query] });
  }
  const title = String(obj?.title || query).trim() || query;
  return { title, subtopics };
}

function parseGaps(raw: string): { title: string; queries: string[] }[] {
  const obj = parseJsonLoose(raw);
  const gaps = Array.isArray(obj?.gaps) ? obj.gaps : [];
  return gaps
    .slice(0, 4)
    .map((g: any) => ({
      title: String(g?.title || g?.topic || '').trim(),
      queries: Array.isArray(g?.queries)
        ? g.queries.map((q: any) => String(q || '').trim()).filter(Boolean).slice(0, 4)
        : [],
    }))
    .filter((g: { title: string }) => !!g.title);
}

async function runPool<T>(items: T[], limit: number, fn: (item: T, idx: number) => Promise<void>): Promise<void> {
  let next = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: size }, async () => {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

const PLAN_SYSTEM = `You are the planning pass of a deep-research run. Decompose the research question into 3-6 distinct subtopics (perspectives/angles) that together cover it. Each subtopic gets 2-3 concrete web search queries. Return ONLY the JSON object, no prose.
{"title":"<short report title>","subtopics":[{"id":"s1","title":"<subtopic>","queries":["<query>","<query>"]}]}`;

function planUser(query: string): string {
  return `Research question: ${query}\n\nReturn the JSON plan now.`;
}

function researcherPrompt(query: string, sub: ResearchSubtopic, notesPath: string): string {
  return [
    'You are a deep-research worker investigating ONE subtopic of a larger question.',
    `Overall question: ${query}`,
    `Subtopic: ${sub.title}`,
    sub.queries.length ? `Starting search queries: ${sub.queries.join(' | ')}` : '',
    '',
    'Method:',
    '- Search with WebSearch (2-3 different phrasings; add the year for time-sensitive topics).',
    '- Fetch the top sources with WebFetch; if a page is JS-rendered or empty, use browser_navigate + browser_snapshot.',
    '- Triangulate every factual claim with 2+ independent sources; prefer primary sources (official docs, repos, papers) and check dates.',
    '- Never invent a fact or a URL: only what you actually fetched.',
    '',
    `Write your notes file to: ${notesPath}`,
    'Notes format (<= 800 words): bullet findings, each with an inline source URL, then a "## Sources" section listing every URL you actually fetched.',
    'When done, reply with one line: DONE — <n> sources.',
  ].filter((l) => l !== undefined).join('\n');
}

const GAP_SYSTEM = `You are the gap-review pass of a deep-research run. Given the notes gathered so far, find CONCRETE coverage gaps only: missing perspectives, unanswered sub-questions, or claims backed by only one source. Return ONLY JSON: {"gaps":[{"title":"...","queries":["..."]}]}. Return {"gaps":[]} if coverage is sufficient.`;

function gapUser(query: string, notes: string): string {
  return `Research question: ${query}\n\nNOTES:\n${notes.slice(0, 40000)}\n\nReturn the gaps JSON now.`;
}

const WRITER_SYSTEM = `You are the writer pass of a deep-research run. Using ONLY the notes provided, write the final report as clean markdown.
Requirements:
- Start with "# <title>".
- STORM-style outline: sections per subtopic, logical order.
- Inline [n] citations for every factual claim; end with a "## Sources" numbered list mapping [n] -> URL.
- State gaps/caveats explicitly; never invent facts beyond the notes.
- Keep it tight and readable.`;

function writerUser(query: string, title: string, notes: string): string {
  return `Research question: ${query}\nReport title suggestion: ${title}\n\nNOTES:\n${notes.slice(0, 60000)}\n\nWrite the final markdown report now.`;
}

function readNotes(notesDir: string): string {
  let files: string[] = [];
  try {
    files = fs.readdirSync(notesDir).filter((f) => f.endsWith('.md')).sort();
  } catch { return ''; }
  return files.map((f) => {
    try {
      return `\n\n### Notes: ${f}\n${fs.readFileSync(path.join(notesDir, f), 'utf-8')}`;
    } catch { return ''; }
  }).join('');
}

function saveStateSafe(state: DeepResearchState): void {
  writeState(state);
}

async function researchSubtopics(
  state: DeepResearchState,
  notesDir: string,
  query: string,
  subs: ResearchSubtopic[],
  tag: string,
): Promise<void> {
  const model = researcherModel();
  await runPool(subs, MAX_CONCURRENT, async (s) => {
    const notesPath = path.join(notesDir, `${tag}-${s.id}.md`);
    const prompt = researcherPrompt(query, s, notesPath);
    try {
      const r = await deps!.runWorker(prompt, model, { tools: RESEARCHER_TOOLS });
      const content = String(r?.content || '').trim();
      let hadFile = false;
      try {
        hadFile = fs.existsSync(notesPath) && fs.statSync(notesPath).size > 40;
      } catch { hadFile = false; }
      if (!hadFile) {
        try {
          fs.mkdirSync(path.dirname(notesPath), { recursive: true });
          fs.writeFileSync(notesPath, content || `(no notes produced for ${s.title})`, 'utf-8');
        } catch { /* best effort */ }
      }
      if (!state.completed.includes(s.id)) state.completed.push(s.id);
      saveStateSafe(state);
    } catch (err) {
      logger.warn({ err, subtopic: s.id }, 'deep-research: researcher failed');
    }
  });
}

/**
 * The pipeline. Throws if deps are unset or a run is already in progress.
 * Returns the final state (phase done|error).
 */
export async function runDeepResearch(query: string): Promise<DeepResearchState> {
  const q = String(query || '').trim();
  if (!q) throw new Error('deep-research: empty query');
  if (!deps) throw new Error('deep-research: deps not set');

  const prev = readState();
  if (prev.running) throw new Error('deep-research: a run is already in progress');

  const slug = slugify(q);
  const runDir = path.join(RESEARCH_DIR, slug);
  const notesDir = path.join(runDir, 'notes');
  try { fs.mkdirSync(notesDir, { recursive: true }); } catch { /* best effort */ }

  const state: DeepResearchState = {
    ...freshState(),
    running: true,
    phase: 'planning',
    query: q,
    slug,
    startedAt: Date.now(),
  };
  saveStateSafe(state);

  try {
    // 1. PLAN — decompose into subtopics + queries (STORM-style coverage).
    const planRaw = await askLocal(plannerModel(), PLAN_SYSTEM, planUser(q), { format: 'json' });
    const plan = parsePlan(planRaw, q);
    state.subtopics = plan.subtopics;
    state.phase = 'researching';
    saveStateSafe(state);
    deps.notify(
      `DEEP RESEARCH ▶ ${plan.title}\n${plan.subtopics.length} subtopics — researching in parallel…`,
      'research',
    );

    // 2. FAN-OUT — parallel researcher workers on the shared fast model.
    await researchSubtopics(state, notesDir, q, plan.subtopics, 'note');

    // 3. GAP REVIEW — one round of re-dispatch on coverage holes.
    state.phase = 'gap_review';
    saveStateSafe(state);
    try {
      const gapRaw = await askLocal(plannerModel(), GAP_SYSTEM, gapUser(q, readNotes(notesDir)), { format: 'json' });
      const gaps = parseGaps(gapRaw);
      if (gaps.length > 0 && state.gapRound < 1) {
        state.gapRound += 1;
        state.phase = 'researching';
        saveStateSafe(state);
        const gapSubs: ResearchSubtopic[] = gaps.map((g, i) => ({
          id: `g${i + 1}`,
          title: g.title,
          queries: g.queries.length ? g.queries : [g.title],
        }));
        await researchSubtopics(state, notesDir, q, gapSubs, 'gap');
      }
    } catch (err) {
      logger.warn({ err }, 'deep-research: gap review failed (continuing)');
    }

    // 4. WRITE — synthesize the cited report.
    state.phase = 'writing';
    saveStateSafe(state);
    const report = await askLocal(plannerModel(), WRITER_SYSTEM, writerUser(q, plan.title, readNotes(notesDir)), {
      timeoutMs: 15 * 60 * 1000,
    });
    let md = String(report || '').trim();
    if (!md.startsWith('#')) md = `# ${plan.title}\n\n${md}`;
    const reportPath = path.join(RESEARCH_DIR, `${slug}.md`);
    ensureDir();
    fs.writeFileSync(reportPath, md + '\n', 'utf-8');

    state.reportPath = reportPath;
    state.phase = 'done';
    state.running = false;
    state.finishedAt = Date.now();
    saveStateSafe(state);

    deps.notify(
      `DEEP RESEARCH ✓ ${plan.title}\nReport: ${reportPath}\n${state.subtopics.length + state.gapRound} subtopics, ${state.completed.length} researcher notes.`,
      'research',
    );
    return state;
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    state.phase = 'error';
    state.running = false;
    state.error = msg;
    state.finishedAt = Date.now();
    saveStateSafe(state);
    try { deps.notify(`DEEP RESEARCH ✗ failed: ${msg}`, 'research'); } catch { /* best effort */ }
    logger.error({ err }, 'deep-research: run failed');
    return state;
  }
}

/** Fire-and-forget: start a run if none is active. Returns whether it started. */
export function startDeepResearch(query: string): { ok: boolean; error?: string } {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: 'empty query' };
  if (readState().running) return { ok: false, error: 'deep research already running' };
  void runDeepResearch(q).catch((err) => logger.error({ err }, 'deep-research: background run crashed'));
  return { ok: true };
}

/** Clear a finished/errored run's status (does not delete the report). */
export function resetDeepResearchStatus(): void {
  const st = readState();
  if (st.running) return;
  writeState(freshState());
}

/**
 * Chat command hook: "research X" / "deep research X" -> start the pipeline.
 * Deterministic; mirrors handleTaskLoopChatCommand. Returns true when it fired.
 */
export function handleDeepResearchChatCommand(text: string): boolean {
  const t = String(text || '').trim();
  const m = t.match(/^\s*(?:deep\s+research|research)\s+(.+?)\s*$/i);
  if (!m) return false;
  const query = m[1].trim().replace(/^on\s+/i, '').trim();
  if (!query || query.length < 4) return false;
  const r = startDeepResearch(query);
  if (!r.ok && r.error && r.error.includes('already running')) {
    return false;
  }
  return r.ok;
}
