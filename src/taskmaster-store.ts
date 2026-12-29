/**
 * Durable versioned Taskmaster design/assignment revisions (handover slices 1/2).
 * Router-state drafts remain planning scratch; published revisions live in SQLite.
 * Publishing validates the payload and rejects stale/out-of-order revisions.
 */
import { getDb } from './db.js';
import { validateRunDesign, validateAssignment, type RunDesign, type Assignment } from './taskmaster-design.js';

function ensureStoreSchema(db: any): void {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS taskmaster_design_revisions (
        project_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        draft_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        published_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, version)
      );
      CREATE TABLE IF NOT EXISTS taskmaster_assignment_revisions (
        task_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        project_id TEXT NOT NULL,
        run_version INTEGER NOT NULL,
        draft_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        published_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, revision)
      );
      CREATE INDEX IF NOT EXISTS idx_tm_assign_project ON taskmaster_assignment_revisions(project_id, run_version);
    `);
  } catch { /* best effort */ }
}

export function publishDesignRevision(projectId: string, version: number, draftId: string, run: RunDesign): boolean {
  try {
    if (!String(projectId || '').trim() || !String(draftId || '').trim()) return false;
    if (!Number.isFinite(Number(version)) || Number(version) < 1) return false;
    const errors = validateRunDesign(run);
    if (errors.length) return false;
    const db = getDb();
    ensureStoreSchema(db);
    const latest = db.prepare(
      'SELECT MAX(version) AS version FROM taskmaster_design_revisions WHERE project_id = ?'
    ).get(projectId) as any;
    if (latest && latest.version !== null && latest.version !== undefined && Number(version) <= Number(latest.version)) return false;
    const info = db.prepare(
      'INSERT OR IGNORE INTO taskmaster_design_revisions (project_id, version, draft_id, payload, published_at) VALUES (?, ?, ?, ?, ?)'
    ).run(projectId, Number(version), draftId, JSON.stringify(run), Date.now());
    return Number(info.changes) > 0;
  } catch { return false; }
}

export function publishAssignmentRevision(input: {
  taskId: string; revision: number; projectId: string; runVersion: number; draftId: string; assignment: Assignment;
}): boolean {
  try {
    if (!String(input.taskId || '').trim() || !String(input.projectId || '').trim()) return false;
    if (!String(input.draftId || '').trim()) return false;
    if (!Number.isFinite(Number(input.revision)) || Number(input.revision) < 1) return false;
    if (!Number.isFinite(Number(input.runVersion)) || Number(input.runVersion) < 1) return false;
    const db = getDb();
    const design = getDesignRevision(input.projectId, Number(input.runVersion));
    if (design && design.draftId !== input.draftId) return false; // stale draft for this run revision
    const run = design?.run || null;
    const errors = validateAssignment(input.assignment, run);
    if (errors.length) return false;
    const latest = db.prepare(
      'SELECT MAX(revision) AS revision FROM taskmaster_assignment_revisions WHERE task_id = ?'
    ).get(input.taskId) as any;
    if (latest && latest.revision !== null && latest.revision !== undefined && Number(input.revision) <= Number(latest.revision)) return false;
    const info = db.prepare(
      'INSERT OR IGNORE INTO taskmaster_assignment_revisions (task_id, revision, project_id, run_version, draft_id, payload, published_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(input.taskId, Number(input.revision), input.projectId, Number(input.runVersion), input.draftId, JSON.stringify(input.assignment), Date.now());
    return Number(info.changes) > 0;
  } catch { return false; }
}

export function getDesignRevision(projectId: string, version: number): { version: number; draftId: string; run: RunDesign; publishedAt: number } | null {
  try {
    ensureStoreSchema(getDb());
    const row = getDb().prepare(
      'SELECT version, draft_id, payload, published_at FROM taskmaster_design_revisions WHERE project_id = ? AND version = ?'
    ).get(projectId, Number(version)) as any;
    if (!row) return null;
    return { version: Number(row.version), draftId: String(row.draft_id), run: JSON.parse(String(row.payload)), publishedAt: Number(row.published_at) };
  } catch { return null; }
}

export function getPublishedDesign(projectId: string): { version: number; draftId: string; run: RunDesign; publishedAt: number } | null {
  try {
    ensureStoreSchema(getDb());
    const row = getDb().prepare(
      'SELECT version, draft_id, payload, published_at FROM taskmaster_design_revisions WHERE project_id = ? ORDER BY version DESC LIMIT 1'
    ).get(projectId) as any;
    if (!row) return null;
    return { version: Number(row.version), draftId: String(row.draft_id), run: JSON.parse(String(row.payload)), publishedAt: Number(row.published_at) };
  } catch { return null; }
}

export function getPublishedAssignments(projectId: string, runVersion?: number): Array<{ taskId: string; revision: number; runVersion: number; assignment: Assignment }> {
  try {
    ensureStoreSchema(getDb());
    const rows = runVersion !== undefined
      ? getDb().prepare('SELECT task_id, revision, run_version, payload FROM taskmaster_assignment_revisions WHERE project_id = ? AND run_version = ? ORDER BY revision DESC').all(projectId, runVersion)
      : getDb().prepare('SELECT task_id, revision, run_version, payload FROM taskmaster_assignment_revisions WHERE project_id = ? ORDER BY run_version DESC, revision DESC').all(projectId);
    const out: Array<{ taskId: string; revision: number; runVersion: number; assignment: Assignment }> = [];
    const seen = new Set<string>();
    for (const r of rows as any[]) {
      if (seen.has(String(r.task_id))) continue;
      seen.add(String(r.task_id));
      out.push({ taskId: String(r.task_id), revision: Number(r.revision), runVersion: Number(r.run_version), assignment: JSON.parse(String(r.payload)) });
    }
    return out;
  } catch { return []; }
}

export function getAssignmentRevision(taskId: string, revision: number): { taskId: string; revision: number; projectId: string; runVersion: number; draftId: string; assignment: Assignment; publishedAt: number } | null {
  try {
    ensureStoreSchema(getDb());
    const row = getDb().prepare(
      'SELECT task_id, revision, project_id, run_version, draft_id, payload, published_at FROM taskmaster_assignment_revisions WHERE task_id = ? AND revision = ?'
    ).get(taskId, Number(revision)) as any;
    if (!row) return null;
    return {
      taskId: String(row.task_id),
      revision: Number(row.revision),
      projectId: String(row.project_id),
      runVersion: Number(row.run_version),
      draftId: String(row.draft_id),
      assignment: JSON.parse(String(row.payload)),
      publishedAt: Number(row.published_at),
    };
  } catch { return null; }
}
