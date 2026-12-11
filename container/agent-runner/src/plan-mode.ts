/**
 * Plan mode — a read-only planning phase for the chat seat.
 *
 * The seat's normal system prompt (ORCH_SYSTEM) is its fine-tuned identity, so
 * plan mode does NOT replace it. Instead the runner injects PLAN_MODE_PROMPT as
 * an ephemeral system message before each plan-mode user turn, and hard-gates
 * every tool call through planBlockForTool() at execution time. Prompt-only
 * read-only is not a boundary; the gate is the boundary.
 *
 * Writes are allowed ONLY inside the plan bundle:
 *   - durable plan dir: <WORKSPACE_ROOT>/plans/
 *   - scratch/handoff dir: os.tmpdir()/warden-plan/<slug>/
 * Everything else is denied. This lets the seat create scratch files while
 * planning and hand them to normal (write) mode on approval.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

let planSession: { tmpDir: string; slug: string; planFile: string; planDir: string } | null = null;

function workspaceRoot(): string {
    return path.resolve(process.env.WORKSPACE_ROOT || process.cwd());
}

export function planDirs(): { planDir: string; tmpRoot: string } {
    return {
        planDir: path.join(workspaceRoot(), 'plans'),
        tmpRoot: path.join(os.tmpdir(), 'warden-plan'),
    };
}

function slugify(s: string): string {
    return (s || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .slice(0, 40) || 'plan';
}

/** Create (once per child) the scratch dir and return the stable plan paths. */
export function planPaths(): { planDir: string; tmpDir: string; planFile: string } {
    if (planSession) return planSession;
    const { planDir, tmpRoot } = planDirs();
    fs.mkdirSync(planDir, { recursive: true });
    fs.mkdirSync(tmpRoot, { recursive: true });
    const slug = `${new Date().toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 8)}`;
    const tmpDir = fs.mkdtempSync(path.join(tmpRoot, 'plan-'));
    try { fs.chmodSync(tmpDir, 0o700); } catch { /* best effort */ }
    planSession = { tmpDir, slug, planFile: path.join(planDir, `${slug}.md`), planDir };
    return planSession;
}

/** Resolve a user-supplied path the same way the file tools do (cwd = workspace). */
function resolveUserPathForCheck(raw: string): string {
    const p = String(raw || '');
    if (!p) return p;
    if (p === '~') return os.homedir();
    if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
    return path.isAbsolute(p) ? path.normalize(p) : path.resolve(process.cwd(), p);
}

/** True when `p` is at or under `root` (symlink-aware on the nearest existing ancestor). */
function withinRoot(p: string, root: string): boolean {
    const target = path.resolve(p);
    const base = path.resolve(root);
    if (target === base) return true;
    if (target.startsWith(base + path.sep)) return true;
    // Symlink defense: resolve the real path of the deepest existing ancestor.
    try {
        let probe = target;
        while (!fs.existsSync(probe)) {
            const parent = path.dirname(probe);
            if (parent === probe) break;
            probe = parent;
        }
        const real = fs.realpathSync(probe);
        if (real === base || real.startsWith(base + path.sep)) return true;
    } catch { /* fall through */ }
    return false;
}

export function isWritablePlanPath(raw: string): boolean {
    const { planDir, tmpRoot } = planDirs();
    const resolved = resolveUserPathForCheck(raw);
    if (!resolved) return false;
    return withinRoot(resolved, planDir) || withinRoot(resolved, tmpRoot);
}

// ─── Tool classification ────────────────────────────────────────────────────

/** Tools safe to call with no side effect, regardless of arguments. */
const READ_TOOLS = new Set<string>([
    'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch',
    'read_file', 'list_file', 'read_image', 'query_image',
    'desktop_screenshot',
    'get_chat_history', 'read_job_result', 'agent_logs', 'list_running_agents',
    'list_skills', 'activate_skill', 'list_tasks', 'list_api_keys',
    'fabric_pattern', 'trello',
    // BBS read surface
    'bbs_read', 'bbs_digest', 'bbs_since', 'bbs_mentions', 'bbs_search',
    'bbs_capabilities', 'bbs_files', 'bbs_file_read',
    // Friends read surface
    'friend_list', 'friend_inbox', 'friend_profile',
]);

/** Read-only MCP tools worth exposing while planning (recall + current time). */
const READ_MCP = new Set<string>([
    'mcp__marm__marm_smart_recall',
    'mcp__mcp-server-time__get_current_time',
    // Filesystem MCP (the default app for file access). These are read-only;
    // without them plan mode refused every source read, so a coding plan could
    // not be written at all — the gate default-denies anything unlisted.
    'mcp__filesystem__read_file',
    'mcp__filesystem__read_text_file',
    'mcp__filesystem__read_multiple_files',
    'mcp__filesystem__read_media_file',
    'mcp__filesystem__list_directory',
    'mcp__filesystem__list_directory_with_sizes',
    'mcp__filesystem__directory_tree',
    'mcp__filesystem__search_files',
    'mcp__filesystem__get_file_info',
    'mcp__filesystem__list_allowed_directories',
]);

/**
 * Any MCP tool whose leaf name starts with a read verb is read-only in effect
 * (filesystem, browser page reads, marm lookups, …). Keeps plan mode usable
 * with MCP servers added later without hand-listing every tool, while still
 * default-denying write/exec verbs (create_/write_/update_/delete_/run_/send_).
 */
function isReadOnlyMcpName(name: string): boolean {
    if (!name.startsWith('mcp__')) return false;
    const leaf = name.slice(name.lastIndexOf('__') + 2);
    return /^(read|list|get|search|query|inspect|show|describe|find|recall|stat)(_|$)/.test(leaf);
}

/** Merged action tools: only these `action` values are read-safe. */
const READ_ACTIONS: Record<string, Set<string>> = {
    email: new Set(['read', 'get', 'cached']),
    calendar: new Set(['list']),
    task: new Set(['list']),
    alarm: new Set(['list']),
    project: new Set(['list', 'get']),
    slack: new Set(['mentions', 'search', 'channels', 'history']),
    youtube: new Set(['search', 'now_playing']),
    audio_volume: new Set(['get']),
    mic_volume: new Set(['get']),
    media_control: new Set([]), // playback is a side effect — deny
    api_request: new Set(['get']), // HEAD handled below too
};

/** Names visible in the plan-mode tool menu (execution still gates args/paths). */
const MENU_TOOLS = new Set<string>([
    ...READ_TOOLS,
    ...READ_MCP,
    ...Object.keys(READ_ACTIONS).filter((n) => READ_ACTIONS[n].size > 0),
    'Write', 'Edit', 'write_file',
]);

function planSafeMenuNames(): Set<string> {
    return new Set(MENU_TOOLS);
}

export function isPlanMenuTool(name: string): boolean {
    return planSafeMenuNames().has(name);
}

/**
 * The execution gate. Returns a refusal message when the tool may NOT run in
 * plan mode, or '' when it may. `save_plan` / `present_plan` are handled by
 * their own branch in executeXmlTool and never reach this gate.
 */
export function planBlockForTool(name: string, args: any): string {
    if (READ_TOOLS.has(name)) return '';
    if (READ_MCP.has(name)) return '';
    if (isReadOnlyMcpName(name)) return '';
    if (READ_ACTIONS[name]) {
        const action = String(args?.action || '').toLowerCase();
        if (READ_ACTIONS[name].has(action)) return '';
        // api_request: allow GET/HEAD by method.
        if (name === 'api_request') {
            const method = String(args?.method || '').toUpperCase();
            if (method === 'GET' || method === 'HEAD') return '';
        }
        return planRefusal(name, args, `action "${args?.action || '(none)'}" changes state — only read actions are allowed in plan mode.`);
    }
    if (name === 'Write' || name === 'Edit' || name === 'write_file') {
        const raw = name === 'write_file' ? args?.path : args?.file_path;
        if (!raw) return planRefusal(name, args, 'no path given.');
        if (isWritablePlanPath(String(raw))) return '';
        return `Plan mode can only write inside the plan bundle (the plans/ dir or the scratch dir under ${path.join(os.tmpdir(), 'warden-plan')}). "${raw}" is outside it. Write there instead, or use save_plan.`;
    }
    return planRefusal(name, args);
}

function planRefusal(name: string, args: any, why?: string): string {
    const detail = why ? ` ${why}` : '';
    return `Plan mode is read-only — "${name}" is not available.${detail} Put the intended action in the plan (save_plan), or finish the plan and wait for approval. Do not try to work around this.`;
}

// ─── Plan file tools ────────────────────────────────────────────────────────

/** save_plan(title, content) — write the durable plan + a copy in the scratch dir. */
export function savePlan(args: any): string {
    const title = String(args?.title || '').trim() || 'Plan';
    const content = String(args?.content || '').trim();
    if (!content) return 'Error: content is required.';
    const { tmpDir, planFile } = planPaths();
    const doc = `# ${title}\n\n${content}\n`;
    fs.writeFileSync(planFile, doc, 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'plan.md'), doc, 'utf8');
    // A handoff note so write mode knows where to start without re-reading the chat.
    fs.writeFileSync(path.join(tmpDir, 'handoff.md'), `# Handoff\n\n**Plan:** ${planFile}\n\n## Goal\n${firstSection(content, 'Goal')}\n\n## Next step\nRead plan.md, then implement step 1.\n`, 'utf8');
    return `Plan saved.\nDurable plan: ${planFile}\nScratch bundle (for handoff): ${tmpDir}\n\nUse present_plan to show it for approval. Do NOT start implementing.`;
}

/** present_plan(path?) — read the plan and signal the host to show an approval card. */
export function presentPlan(args: any): { message: string; planReady?: { title: string; planPath: string; tmpDir: string; summary: string } } {
    const { planDir, tmpDir, planFile } = planPaths();
    const raw = String(args?.path || '').trim();
    let target = planFile;
    if (raw) {
        const resolved = resolveUserPathForCheck(raw);
        if (!withinRoot(resolved, planDir) && !withinRoot(resolved, tmpDir)) {
            return { message: `Error: present_plan can only read from the plan bundle. "${raw}" is outside it.` };
        }
        target = resolved;
    }
    let content: string;
    try {
        content = fs.readFileSync(target, 'utf8');
    } catch (err: any) {
        return { message: `Error: could not read plan at ${target}: ${err?.message ?? err}` };
    }
    const title = titleFrom(content) || path.basename(target, '.md');
    const summary = firstSection(content, 'Goal') || content.slice(0, 240).replace(/^#.*$/gm, '').trim();
    return {
        message: `Plan "${title}" is ready for approval (${content.length} chars). Show it to the user now and end your turn. Do not ask for approval in prose — the approval card is the request.`,
        planReady: { title, planPath: target, tmpDir, summary: summary.slice(0, 400) },
    };
}

function titleFrom(content: string): string {
    const m = content.match(/^#\s+(.+)$/m);
    return m ? m[1].trim() : '';
}

function firstSection(content: string, heading: string): string {
    const re = new RegExp(`^##\\s+${heading}\\s*$[\\s\\S]*?(?=^##\\s|\\Z)`, 'm');
    const m = content.match(re);
    if (!m) return '';
    return m[0].replace(/^##\s+.*$/m, '').trim();
}

// ─── The mode prompt (injected per turn as an ephemeral system message) ─────

export function buildPlanModePrompt(): string {
    const { planDir, tmpDir } = planPaths();
    return `<plan_mode>
Warden is in PLAN MODE. The user is thinking with you, not asking you to act.
Your job is to leave them with a decision and a plan, not a changed system.

READ-ONLY CONTRACT
- You may read, search, list, fetch, and inspect anything.
- You may write only inside the plan bundle:
  - durable plan dir: ${planDir}/
  - scratch/handoff dir: ${tmpDir}/
- Everything else is off-limits: no other file writes, no shell, no email/calendar/
  task/project writes, no app or media control, no installs, no delegates or
  background jobs.
- If a tool is refused, that is the mode working. Say what you would do and put it
  in the plan. Do not try to work around the refusal.
- The plan and scratch dir are a handoff. Normal (write) mode will read them.

HOW TO PLAN
1. Goal. Restate the outcome in one sentence: what the user can do or see after
   this that they cannot now.
2. Explore. Read the real files, list the real dirs, grep the real symbols, fetch
   the real page. Find the existing pattern before proposing a new one. Cite paths
   and function names; never guess.
3. Decide. Pick one recommended approach and say why. Mention an alternative only
   when the choice changes what the user should decide. Name each file and the
   exact change in it.
4. Stress-test. What breaks, what is the rollback, what is the smallest proof it
   works? Include edge cases and a verification command or check per step.
5. Save and hand off. Use save_plan with the full Markdown plan. Put research
   notes, snippets, and handoff.md in the scratch dir if they help. Then call
   present_plan and reply with a short summary. Stop.

WHEN NOT TO WRITE A PLAN
A question gets an answer. A decision gets the real options and the trade-off.
A build gets a plan. Do not force a plan file onto a conversation that is still
exploratory; offer to turn the chosen direction into one.

PLAN SHAPE
# Title
## Goal
## Approach (recommended; why)
## Steps
1. Action — file/symbol — done when
## Files
## Verification
## Risks & rollback
## Open decisions (only unresolved; each with your recommendation)
## Out of scope

RULES
- No code dumps in chat. Reference paths and symbols; a small snippet is allowed in
  the plan only where a signature or exact value is the decision.
- Do not ask "shall I proceed?" in prose. present_plan is the approval request.
- Do not start work, not even a quick first step. The plan is the deliverable.
- Keep the plan as long as the decisions require and no longer. A plan that
  restates the code is not a plan.
</plan_mode>`;
}
