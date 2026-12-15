/**
 * Goal heartbeat / nudge-loop config, shared by the status API, the task-loop
 * driver, and the agent-runner (which reads the same JSON file directly via
 * WORKSPACE_ROOT/groups/owner/goal-heartbeat.json).
 */
import fs from 'fs';
import path from 'path';
import { GROUPS_DIR } from './config.js';

export interface GoalHeartbeatConfig {
  /** Master switch for the nudge + task loop (the widget toggle). */
  enabled: boolean;
  /** Optional user goal; blank means the default "finish the task list" goal. */
  goal: string;
  /** Nudge injection cadence AND task-loop re-fire interval. */
  intervalMinutes: number;
  lastInjectedAt: string | null;
  /** Optional project scope; null/'' = all projects. */
  projectId: string | null;
  /** ISO time to arm a delayed start (e.g. "finish them tonight"); null = now/interval. */
  armedAt: string | null;
  /** Local model the standalone task-loop worker runs on. */
  model: string;
}

export const DEFAULT_TASK_LOOP_MODEL = 'qwen4-35b-a3b-unlocked';

export const DEFAULT_GOAL_HEARTBEAT_INTERVAL = 5;

export const DEFAULT_TASK_LOOP_GOAL =
  'Finish the open work tasks sequentially: pick the next open task, do it completely, test it, mark it complete, then move to the next task. Do not stop until the task list is empty or a test cannot be fixed.';

export function ownerGroupDir(): string {
  return path.join(GROUPS_DIR, 'owner');
}

export function goalHeartbeatJsonPath(): string {
  return path.join(ownerGroupDir(), 'goal-heartbeat.json');
}

export function readGoalHeartbeatConfig(): GoalHeartbeatConfig {
  try {
    const j = JSON.parse(fs.readFileSync(goalHeartbeatJsonPath(), 'utf8'));
    const interval = Math.round(Number(j.intervalMinutes));
    return {
      enabled: !!j.enabled,
      goal: typeof j.goal === 'string' ? j.goal : '',
      intervalMinutes: Number.isFinite(interval) && interval >= 1 ? interval : DEFAULT_GOAL_HEARTBEAT_INTERVAL,
      lastInjectedAt: typeof j.lastInjectedAt === 'string' ? j.lastInjectedAt : null,
      projectId: typeof j.projectId === 'string' && j.projectId.trim() ? j.projectId.trim() : null,
      armedAt: typeof j.armedAt === 'string' && j.armedAt.trim() ? j.armedAt.trim() : null,
      model: typeof j.model === 'string' && j.model.trim() ? j.model.trim() : DEFAULT_TASK_LOOP_MODEL,
    };
  } catch {
    return {
      enabled: false,
      goal: '',
      intervalMinutes: DEFAULT_GOAL_HEARTBEAT_INTERVAL,
      lastInjectedAt: null,
      projectId: null,
      armedAt: null,
      model: DEFAULT_TASK_LOOP_MODEL,
    };
  }
}

export function writeGoalHeartbeatConfig(cfg: GoalHeartbeatConfig): void {
  fs.mkdirSync(ownerGroupDir(), { recursive: true });
  fs.writeFileSync(goalHeartbeatJsonPath(), JSON.stringify(cfg, null, 2));
}
