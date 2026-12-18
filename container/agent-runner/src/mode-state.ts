/**
 * Minimal shared mode state for tool-layer guards.
 * Task mode is ON only while the host reports a task phase
 * (briefing | planning | executing). When it is off, the seat has no
 * task-mode tools and its shell must not reach the task-mode endpoints.
 */
let taskPhase = '';

export function setTaskPhase(phase: unknown): void {
    taskPhase = String(phase || '');
}

export function isTaskModeActive(): boolean {
    return taskPhase !== '';
}
