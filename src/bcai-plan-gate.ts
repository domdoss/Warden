/**
 * BC-AI plan gate: a bc-ai PLAN request authors a plan through Warden's normal
 * plan mode, then parks at the approval step for a short window (default 5 min)
 * so the owner can veto by replying "no"/"cancel"/etc. If no veto arrives, the
 * plan auto-approves and the normal task loop runs it.
 */
export interface BcaiPlanGate {
    title: string;
    plan: any;
    startedAt: number;
    expiresAt: number;
}

let gate: (BcaiPlanGate & { timer: NodeJS.Timeout }) | null = null;

export function armBcaiPlanGate(plan: any, onTimeout: () => void, ms = 300_000): BcaiPlanGate | null {
    cancelBcaiPlanGate();
    const now = Date.now();
    const timer = setTimeout(() => {
        const g = gate;
        gate = null;
        if (g) {
            try { onTimeout(); } catch { /* best effort */ }
        }
    }, Math.max(1000, ms));
    const t: any = timer;
    if (t && typeof t.unref === 'function') t.unref();
    gate = {
        title: String(plan?.title || 'Plan'),
        plan: plan || {},
        startedAt: now,
        expiresAt: now + Math.max(1000, ms),
        timer,
    };
    return { title: gate.title, plan: gate.plan, startedAt: gate.startedAt, expiresAt: gate.expiresAt };
}

export function cancelBcaiPlanGate(): boolean {
    if (!gate) return false;
    clearTimeout(gate.timer);
    gate = null;
    return true;
}

export function getBcaiPlanGate(): BcaiPlanGate | null {
    if (!gate) return null;
    return { title: gate.title, plan: gate.plan, startedAt: gate.startedAt, expiresAt: gate.expiresAt };
}

export function isBcaiPlanGateActive(): boolean {
    return !!gate;
}

const VETO_RE = /^\s*(?:no+|nope|nah|stop|cancel|abort|deny|denied|veto|don'?t|do\s+not|no\s+thanks|don'?t\s+(?:run|do|start|execute)(?:\s+(?:it|that|this))?|do\s+not\s+(?:run|do|start|execute)(?:\s+(?:it|that|this))?|cancel\s+(?:it|that|this)|stop\s+(?:it|that|this))\s*[.!]*\s*$/i;

export function isBcaiPlanGateVeto(text: string): boolean {
    return VETO_RE.test(String(text || '').trim());
}
