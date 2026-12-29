/**
 * General plan contract for task/plan mode: a structured, groundable,
 * validatable specification shared by the Atlas briefing phase and Taskmaster.
 *
 * The contract is the handoff contract. Ground truth is declared as refs and
 * resolved verbatim by the host (not re-typed by an LLM); constraints carry
 * machine-checkable `forbid` rules for the generated task tree.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface GroundTruthRef {
  kind: 'file' | 'endpoint' | 'url' | 'id';
  ref: string;
  why?: string;
}

export interface PlanConstraint {
  id?: string;
  rule: string;
  forbid?: string[];
  applies_to?: string[];
}

export interface PlanContract {
  goal?: string;
  scope?: string;
  ground_truth?: GroundTruthRef[];
  constraints?: Array<string | PlanConstraint>;
  output?: string;
  done?: string;
  /** Directory task commands, tests and files run in (repo root or project dir). */
  working_directory?: string;
  /** How a task's completion is verified (the check command contract). */
  verification?: string;
  allowed_hosts?: string[];
  repo_root?: string;
}

export function parsePlanContract(raw: unknown): PlanContract | null {
  if (!raw) return null;
  if (typeof raw === 'object') return raw as PlanContract;
  const s = String(raw).trim();
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' ? (v as PlanContract) : null;
  } catch {
    return null;
  }
}

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

const MAX_FILE_BYTES = 80_000;
const MAX_TOTAL_BYTES = 1_600_000;

/** Resolve declared ground-truth refs to verbatim text. Local files always;
 *  endpoints loopback only; urls only explicitly allow-listed hosts. Read-only,
 *  capped. Never throws — reports per-ref errors. */
export async function resolveContractGroundTruth(
  contract: PlanContract,
  cwd?: string,
): Promise<{ text: string; errors: string[] }> {
  const out: string[] = [];
  const errors: string[] = [];
  const refs = Array.isArray(contract.ground_truth) ? contract.ground_truth! : [];
  const allowed = new Set((contract.allowed_hosts || []).map((h) => String(h).toLowerCase()));
  const root = contract.repo_root ? expandHome(String(contract.repo_root)) : (cwd || process.cwd());
  let used = 0;

  for (const r of refs) {
    if (!r || !r.ref) continue;
    const kind = String(r.kind || 'file').toLowerCase();
    const why = r.why ? ` (${r.why})` : '';
    try {
      if (kind === 'file') {
        const rawPath = expandHome(String(r.ref));
        const p = path.isAbsolute(rawPath) ? rawPath : path.resolve(root, rawPath);
        if (!fs.existsSync(p)) { errors.push(`ground_truth file missing: ${r.ref}`); continue; }
        const st = fs.statSync(p);
        if (st.isDirectory()) {
          const skipDirs = new Set(['node_modules', '.git', 'dist', 'coverage', '.next', '.cache']);
          const files: string[] = [];
          const walk = (dir: string, depth: number) => {
            if (depth > 5 || files.length >= 300) return;
            let entries: fs.Dirent[] = [];
            try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const e of entries) {
              if (e.name.startsWith('.') && e.name !== '.') continue;
              const full = path.join(dir, e.name);
              if (e.isDirectory()) { if (!skipDirs.has(e.name)) walk(full, depth + 1); }
              else if (e.isFile()) files.push(full);
            }
          };
          walk(p, 0);
          const parts: string[] = [];
          let dirUsed = 0;
          for (const f of files) {
            if (used + dirUsed >= MAX_TOTAL_BYTES) break;
            let stat: fs.Stats;
            try { stat = fs.statSync(f); } catch { continue; }
            if (stat.size > MAX_FILE_BYTES) { parts.push(`### ${path.relative(p, f)} (skipped: ${stat.size} bytes > ${MAX_FILE_BYTES})`); continue; }
            if (dirUsed + stat.size > MAX_TOTAL_BYTES - used) break;
            let body = '';
            try { body = fs.readFileSync(f, 'utf8'); } catch { continue; }
            dirUsed += stat.size;
            parts.push(`### ${path.relative(p, f)}\n${body}`);
          }
          used += dirUsed;
          out.push(`## SOURCE (directory) ${r.ref}${why}\n\n` + (parts.length ? parts.join('\n\n') : '(no readable files)'));
          continue;
        }
        const size = st.size;
        if (size > MAX_FILE_BYTES) {
          errors.push(`ground_truth file too large (${size} bytes, cap ${MAX_FILE_BYTES}): ${r.ref}`);
          continue;
        }
        if (used + size > MAX_TOTAL_BYTES) {
          errors.push(`ground truth budget exceeded before ${r.ref}`);
          continue;
        }
        const body = fs.readFileSync(p, 'utf8');
        used += size;
        out.push(`## SOURCE (file) ${r.ref}${why}\n\n${body}`);
      } else if (kind === 'endpoint') {
        const u = new URL(String(r.ref));
        if (!/^(127\.0\.0\.1|localhost|::1)$/.test(u.hostname)) {
          errors.push(`endpoint not loopback: ${r.ref}`);
          continue;
        }
        const res = await fetch(u.toString(), { signal: AbortSignal.timeout(5000) });
        if (!res.ok) { errors.push(`endpoint HTTP ${res.status}: ${r.ref}`); continue; }
        const body = (await res.text()).slice(0, 20000);
        used += body.length;
        out.push(`## SOURCE (endpoint) ${r.ref}${why}\n\n${body}`);
      } else if (kind === 'url') {
        const u = new URL(String(r.ref));
        if (!allowed.has(u.hostname.toLowerCase())) {
          errors.push(`url host not allow-listed: ${r.ref} (declare allowed_hosts or read it yourself into the briefing)`);
          continue;
        }
        const res = await fetch(u.toString(), { signal: AbortSignal.timeout(8000) });
        if (!res.ok) { errors.push(`url HTTP ${res.status}: ${r.ref}`); continue; }
        const body = (await res.text()).slice(0, 20000);
        used += body.length;
        out.push(`## SOURCE (url) ${r.ref}${why}\n\n${body}`);
      } else {
        out.push(`## SOURCE (id) ${r.ref}${why}`);
      }
    } catch (e: any) {
      errors.push(`ground_truth ${kind} ${r.ref}: ${e?.message || e}`);
    }
    if (used >= MAX_TOTAL_BYTES) break;
  }
  return { text: out.join('\n\n'), errors };
}

/** Resolve the project's working directory from the contract (absolute or ~
 *  path); falls back to repo_root for older contracts. Undefined if missing or
 *  not an existing directory. */
export function resolveWorkingDirectory(contract: PlanContract | null): string | undefined {
  const raw = String(contract?.working_directory || contract?.repo_root || '').trim();
  if (!raw) return undefined;
  const p = expandHome(raw);
  try {
    return fs.existsSync(p) && fs.statSync(p).isDirectory() ? p : undefined;
  } catch {
    return undefined;
  }
}

export function renderPlanContract(c: PlanContract): string {
  const parts: string[] = [];
  const add = (label: string, v: unknown) => {
    if (v === undefined || v === null) return;
    const s = typeof v === 'string' ? v.trim() : JSON.stringify(v);
    if (s) parts.push(`- ${label}: ${s}`);
  };
  add('Goal', c.goal);
  add('Scope', c.scope);
  add('Working directory', c.working_directory);
  add('Output contract', c.output);
  add('Verification', c.verification);
  add('Done means', c.done);
  if (Array.isArray(c.constraints) && c.constraints.length) {
    const lines = c.constraints.map((x) => {
      if (typeof x === 'string') return `  - ${x}`;
      if (x && typeof x === 'object') {
        const scope = x.applies_to?.length ? ` [applies to: ${x.applies_to.join(', ')}]` : '';
        const forbid = x.forbid?.length ? ` (forbids: ${x.forbid.join('; ')})` : '';
        return `  - ${x.rule}${scope}${forbid}`;
      }
      return `  - ${String(x)}`;
    });
    parts.push('- Constraints:\n' + lines.join('\n'));
  }
  if (Array.isArray(c.ground_truth) && c.ground_truth.length) {
    const lines = c.ground_truth.map((g) => `  - ${g.kind}: ${g.ref}${g.why ? ` — ${g.why}` : ''}`);
    parts.push('- Ground-truth sources (attached verbatim below):\n' + lines.join('\n'));
  }
  return parts.join('\n');
}

/** Validate a generated task tree against the contract's machine-checkable
 *  constraints (forbid/applies_to). Returns problem strings (empty = ok). */
export function validateTaskTree(contract: PlanContract | null, rootTasks: any[]): string[] {
  const problems: string[] = [];
  if (!contract || !Array.isArray(rootTasks) || !rootTasks.length) return problems;
  const constraints = Array.isArray(contract.constraints) ? contract.constraints : [];
  const walk = (items: any[]): Array<{ title: string; text: string }> => {
    const all: Array<{ title: string; text: string }> = [];
    for (const it of (items || [])) {
      if (!it || typeof it !== 'object') continue;
      const title = String(it.title || '');
      const text = [
        title,
        it.description || '',
        ...(Array.isArray(it.definition_of_done) ? it.definition_of_done : []),
      ].join('\n').toLowerCase();
      all.push({ title, text });
      if (Array.isArray(it.subtasks) && it.subtasks.length) all.push(...walk(it.subtasks));
    }
    return all;
  };
  const tasks = walk(rootTasks);
  for (const c of constraints) {
    if (!c || typeof c !== 'object') continue;
    const forbid = (c.forbid || []).map((s) => String(s).toLowerCase()).filter(Boolean);
    if (!forbid.length) continue;
    const applies = (c.applies_to || []).map((s) => String(s).toLowerCase()).filter(Boolean);
    for (const t of tasks) {
      if (applies.length && !applies.some((a) => t.text.includes(a))) continue;
      for (const f of forbid) {
        if (t.text.includes(f)) {
          problems.push(`constraint "${c.id || c.rule}" violated by task "${t.title}": forbidden "${f}"`);
        }
      }
    }
  }
  return problems;
}
