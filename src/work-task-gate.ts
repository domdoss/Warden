/**
 * Completion guard for work tasks.
 *
 * Completion is earned, not self-reported:
 *  - A task with a `test_command` may only be marked `completed` when that
 *    command actually passes right now.
 *  - A task without a `test_command` cannot be jumped straight to `completed`
 *    from pending/in_progress. The task loop runs it and parks it in `review`;
 *    only a task already in `review` can be closed by a reviewer.
 *
 * Before this guard the LLM could call `update_work_task` with status=done (or
 * PUT /api/work-tasks/:id) and the host believed it — which is how tasks got
 * bulk-marked "completed" even though some had no work at all.
 */
import { spawnSync } from 'node:child_process';
import type { WorkTask } from './db.js';
import { parseDefinitionOfDone } from './definition-of-done.js';

export function normalizeTaskStatus(raw: unknown): string {
  const r = String(raw ?? '').toLowerCase().trim();
  if (r === 'done' || r === 'complete' || r === 'completed') return 'completed';
  if (r === 'todo' || r === 'open' || r === 'pending' || r === 'queued') return 'pending';
  if (r === 'in_progress' || r === 'in-progress' || r === 'working') return 'in_progress';
  if (r === 'review' || r === 'needs_review' || r === 'needs-review' || r === 'in_review') return 'review';
  if (r === 'canceled' || r === 'cancelled') return 'cancelled';
  if (r === 'failed') return 'failed';
  return raw as string;
}

export interface CompletionGateResult {
  ok: boolean;
  error?: string;
}

export function verifyTaskCompletion(
  task: Pick<WorkTask, 'test_command' | 'status' | 'definition_of_done'> | undefined,
  incomingTestCommand?: string,
): CompletionGateResult {
  if (!task) return { ok: false, error: 'task not found' };
  const dod = parseDefinitionOfDone(task.definition_of_done);
  if (!dod.ok) {
    return {
      ok: false,
      error: `cannot mark completed: ${dod.error}. Add definition_of_done = [{\"criterion\":\"...\",\"proof\":\"...\"}] (each item needs a proof or 'n/a: reason').`,
    };
  }
  const cmd = String(incomingTestCommand ?? task.test_command ?? '').trim();
  if (!cmd) {
    if (task.status === 'review') return { ok: true };
    return {
      ok: false,
      error:
        'cannot mark completed: task has no test_command and is not in review. Let the task loop run it first (finished work lands in review), or add a test_command that verifies it.',
    };
  }
  try {
    const r = spawnSync('bash', ['-lc', cmd], {
      timeout: 180_000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (r.status === 0) return { ok: true };
    const tail = `${r.stdout || ''}\n${r.stderr || ''}`
      .trim()
      .split('\n')
      .filter(Boolean)
      .slice(-8)
      .join('\n')
      .slice(0, 800);
    return {
      ok: false,
      error: `cannot mark completed: test_command failed (exit ${r.status ?? 'null'})${
        tail ? ` — ${tail}` : ''
      }`,
    };
  } catch (err: any) {
    return {
      ok: false,
      error: `cannot mark completed: test_command error: ${err?.message ?? err}`,
    };
  }
}
