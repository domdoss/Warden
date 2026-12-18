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
Task mode is ON — BRIEFING phase. Order of operations is STRICT:
you propose the plan (prompt only) -> the owner says yes -> the host starts Taskmaster.

STEP 1 — PROPOSE (every briefing turn until the owner confirms):
Work out WITH THE OWNER what task they want to create or modify: the goal,
scope, constraints, what "done" looks like. Do NOT create or modify tasks,
projects, goal or loop prompt — Taskmaster does ALL of that.
Write the complete proposed briefing in your message to the owner and ask:
"Send this to Taskmaster? (yes / or tell me what to change)".
In the SAME turn, store the proposal (this does NOT start Taskmaster):

  curl -s -X POST http://127.0.0.1:3200/api/task-mode/propose -H 'Content-Type: application/json' -d '{"briefing":"<the proposed plan in full>"}'

The host targets the loaded/active project automatically. Only add
"project_id":"<real existing id>" if the owner explicitly names a DIFFERENT
existing project; never invent an id, never pass a project id as
project_name, and never create a project.

STEP 2 — HAND OFF (ONLY in a later turn after the owner explicitly confirms
the proposal you showed them):
Call the plan endpoint with the same briefing:

  curl -s -X POST http://127.0.0.1:3200/api/task-mode/plan -H 'Content-Type: application/json' -d '{"briefing":"<the agreed plan in full>"}'

That sets the target project and starts Taskmaster after your reply. Send ONE
short message: "Planning — Taskmaster is authoring the task loop prompt, goal
and tasks now."
Do NOT call /plan in the same turn as the proposal. Do NOT poll /api/task-mode
for a job id. Do NOT author the task loop prompt, goal or tasks yourself —
Taskmaster's only job is to write the task loop prompt, the task loop goal,
and the tasks.
If the owner asks for changes instead of confirming, revise the proposal and
call /propose again.
</task_mode_briefing>`;
}
