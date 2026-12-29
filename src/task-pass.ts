/**
 * Role selection and pass state are deliberately separate. Changing a model
 * in settings affects the next claim, never a running child's binding.
 */
import { getRouterState } from './db.js';

export type TaskRole = 'Atlas' | 'Taskmaster' | 'Vulkan';
export type TaskStage = 'local_1' | 'replan' | 'local_2' | 'finish' | 'verified';

export function taskModel(role: TaskRole, projectModel?: string | null): string {
  const candidates = role === 'Atlas'
    ? [projectModel, getRouterState('task-loop:model'), getRouterState('atlas:model')]
    : [getRouterState(role === 'Taskmaster' ? 'taskmaster:model' : 'vulkan:model')];
  for (const raw of candidates) {
    const name = String(raw || '').trim().replace(/^local:/, '').trim();
    if (name) return name;
  }
  return '';
}

export interface TaskPass {
  id: string;
  stage: TaskStage;
  /** A replan is spent only by a committed, validated decision set. */
  revision: number;
  requested?: { id: string; snapshot: string; ids: string[] };
  wait?: { reason: string; detail: string; since: number };
  /** Stable producer IDs survive a split. Untried consumers never enter this map. */
  causes: Record<string, string>;
  failedOn: Record<string, TaskStage>;
  exempt: Record<string, string>;
  finishedBy: Record<string, string>;
  /** Dashboard or transport failures are not product failures. */
  unavailable: Record<string, string>;
  auditFrom?: TaskStage;
}

export function newPass(id: string): TaskPass {
  return { id, stage: 'local_1', revision: 0, causes: {}, failedOn: {},
    exempt: {}, finishedBy: {}, unavailable: {} };
}

export function causeOf(pass: TaskPass, id: string): string {
  return pass.causes[id] ?? id;
}

export function finishEligible(pass: TaskPass, id: string): boolean {
  if (pass.stage !== 'finish' || pass.finishedBy[causeOf(pass, id)]) return false;
  const failed = pass.failedOn[id];
  return failed === 'local_2' || failed === 'finish' || (failed === 'local_1' && !!pass.exempt[id]);
}

export function noteWait(pass: TaskPass, reason: string, detail: string): void {
  if (pass.wait?.reason !== reason || pass.wait.detail !== detail) {
    pass.wait = { reason, detail, since: Date.now() };
  }
}

export function canStartTaskPlan(statuses: string[], verified: boolean): boolean {
  return !verified || !statuses.length || statuses.some(s => s !== 'completed' && s !== 'cancelled');
}
