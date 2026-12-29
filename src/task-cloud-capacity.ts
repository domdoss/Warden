/**
 * Shared in-memory capacity limiter for cloud model requests.
 *
 * Local task-loop workers are bounded by task-loop:workers; cloud requests
 * (Taskmaster planning, reassessment, cloud worker attempts and Vulkan
 * escalation) share the independent task-loop:cloud-workers pool.
 */
import { getRouterState } from './db.js';

export type CloudRequestKind = 'planning' | 'reassessment' | 'escalation' | 'worker';

export interface CloudRequestInfo {
  kind: CloudRequestKind;
  model: string;
  label?: string;
  projectId?: string | null;
  taskId?: string | null;
  attemptId?: string | null;
}

export interface CloudCapacityRequest extends CloudRequestInfo {
  id: string;
  startedAt: number;
}

export interface CloudCapacitySnapshot {
  limit: number;
  active: number;
  requests: CloudCapacityRequest[];
}

export interface CloudSlot {
  id: string;
  info: CloudRequestInfo;
  release(): void;
}

export class CloudCapacityError extends Error {
  code: string;
  constructor(message: string, code = 'cloud_capacity_unavailable') {
    super(message);
    this.name = 'CloudCapacityError';
    this.code = code;
  }
}

/** Derive local vs cloud purely from the selected model reference. */
export function isCloudModel(model: unknown): boolean {
  const m = String(model ?? '').trim();
  if (!m) return false;
  return /^cloud\//i.test(m)
    || /^opencode/i.test(m)
    || /:cloud(?:$|[^a-z0-9])/i.test(m)
    || /-cloud(?:$|[^a-z0-9])/i.test(m);
}

export function getCloudWorkersLimit(raw?: unknown): number {
  let value: number;
  if (raw !== undefined) {
    value = Number(raw);
  } else {
    try {
      value = Number(getRouterState('task-loop:cloud-workers') || '0');
    } catch {
      value = 0;
    }
  }
  if (!Number.isFinite(value)) return 0;
  return Math.min(4, Math.max(0, Math.floor(value)));
}

const active = new Map<string, CloudCapacityRequest>();
const waiters = new Set<() => void>();
let seq = 0;

function notifyWaiters(): void {
  for (const wake of [...waiters]) {
    waiters.delete(wake);
    try { wake(); } catch { /* ignore */ }
  }
}

function createSlot(info: CloudRequestInfo): CloudSlot {
  const id = `${info.kind}-${Date.now().toString(36)}-${++seq}`;
  const record: CloudCapacityRequest = { ...info, id, startedAt: Date.now() };
  active.set(id, record);
  let released = false;
  return {
    id,
    info: { ...info },
    release() {
      if (released) return;
      released = true;
      active.delete(id);
      notifyWaiters();
    },
  };
}

export function cloudCapacitySnapshot(): CloudCapacitySnapshot {
  return {
    limit: getCloudWorkersLimit(),
    active: active.size,
    requests: [...active.values()].map((r) => ({ ...r })),
  };
}

export function cloudActiveCount(): number {
  return active.size;
}

export function tryAcquireCloudSlot(info: CloudRequestInfo): CloudSlot | null {
  const limit = getCloudWorkersLimit();
  if (limit <= 0) return null;
  if (active.size >= limit) return null;
  return createSlot(info);
}

/** Wait for a cloud capacity change, a timeout, or abort. */
export function waitForCloudCapacity(timeoutMs = 500, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      waiters.delete(finish);
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    waiters.add(finish);
    const timer = setTimeout(finish, Math.max(1, timeoutMs));
    if (typeof (timer as any).unref === 'function') (timer as any).unref();
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/** Acquire a cloud slot, waiting for another cloud request to finish. */
export async function acquireCloudSlot(
  info: CloudRequestInfo,
  opts: { signal?: AbortSignal; waitMs?: number } = {},
): Promise<CloudSlot> {
  const deadline = opts.waitMs && opts.waitMs > 0 ? Date.now() + opts.waitMs : 0;
  for (;;) {
    if (opts.signal?.aborted) {
      throw new CloudCapacityError('cloud request aborted', 'aborted');
    }
    const limit = getCloudWorkersLimit();
    if (limit <= 0) {
      throw new CloudCapacityError(
        'cloud capacity is disabled (task-loop:cloud-workers=0); no cloud request was started',
        'cloud_capacity_zero',
      );
    }
    const slot = tryAcquireCloudSlot(info);
    if (slot) return slot;
    if (deadline && Date.now() >= deadline) {
      throw new CloudCapacityError(
        `cloud capacity is busy (${active.size}/${limit} active); no cloud request was started`,
        'cloud_capacity_timeout',
      );
    }
    const remaining = deadline ? Math.max(1, deadline - Date.now()) : 500;
    await waitForCloudCapacity(Math.min(500, remaining), opts.signal);
  }
}
