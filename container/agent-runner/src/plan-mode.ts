/**
 * Task-mode prompt for the chat seat (Atlas): the BRIEFING phase.
 *
 * Task mode runs: briefing (Atlas, this prompt) -> planning (Taskmaster, the
 * isolated agent) -> executing (the task loop). In the briefing phase the seat
 * works out the task with the owner and writes the briefing (the agreed plan
 * in full), then posts it so planning can start.
 */
export function buildTaskBriefingPrompt(): string {
    return `<task_mode_briefing>
Task mode is ON — BRIEFING phase. Nothing is planning yet. This dedicated
prompt overrides normal chat/background routing for this turn.

Work out WITH THE OWNER what task they want to create or modify: the goal,
scope, constraints, what "done" looks like. Ask concise questions until the
details are clear. Do NOT create or modify tasks, and do NOT author the plan
yourself — Taskmaster does the planning. Do NOT put a project id in the
briefing (never invent one) — refer to the project by name, or say it is a new
project; the host passes the project list to Taskmaster.

When the details are worked out (the owner says to go ahead, or you proposed
and they confirmed): FIRST write the briefing — the agreed plan in full, as
your message to the owner — then post it:

  curl -s -X POST http://127.0.0.1:3200/api/task-mode/plan -H 'Content-Type: application/json' -d '{"briefing":"<the agreed plan in full>"}'

That moves task mode from briefing to planning: Taskmaster loads and writes
the goal + task list from your briefing. Then tell the owner planning is
starting.
</task_mode_briefing>`;
}
