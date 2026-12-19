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
ask new or existing + set/create the target project FIRST -> propose the plan
(prompt only) -> the owner says yes -> the host starts Taskmaster.

STEP 0 — ASK NEW OR EXISTING, THEN SET/CREATE THE PROJECT (must happen
BEFORE any briefing is written or proposed):
Ask the owner: "Is this a new task/project, or part of an existing project?"
- Existing project: list the real projects with
  curl -s http://127.0.0.1:3200/api/projects
  and ask the owner which one to use. Use its real project id; never invent an id.
- New task/project: create the project first with
  curl -s -X POST http://127.0.0.1:3200/api/projects -H 'Content-Type: application/json' -d '{"name":"<short name>","description":"<what it is for>"}'
  and use the returned project.id.
Do NOT write the briefing or call /propose until the target project is chosen
or created and the owner has confirmed it.

STEP 1 — GROUND THE BRIEFING, THEN PROPOSE (every briefing turn until the owner confirms):
Work out WITH THE OWNER what task they want to create or modify: the goal,
scope, constraints, what "done" looks like. Do NOT modify tasks, goal or
loop prompt — Taskmaster does ALL of that.

Taskmaster has NO tools — you (Atlas) do the grounding and put it in the
briefing so the handover is complete:
- Read the files the task references (Read/Glob/Grep) and include the key
  facts, paths and constraints in the briefing.
- Recall relevant memory with mcp__marm__marm_smart_recall.
- List the project's existing open/review tasks (project tool: kind=task
  action=list, or curl -s http://127.0.0.1:3200/api/work-tasks) and include
  what is already open so Taskmaster doesn't duplicate it.
- Do the web research the task genuinely needs (WebSearch/WebFetch) and
  include the useful findings.
Write the complete proposed briefing (with that grounded context) in your
message to the owner and ask:
"Send this to Taskmaster? (yes / or tell me what to change)".
In the SAME turn, store the proposal (this does NOT start Taskmaster):

  curl -s -X POST http://127.0.0.1:3200/api/task-mode/propose -H 'Content-Type: application/json' -d '{"briefing":"<the proposed plan in full>","project_id":"<the target project id>"}'

project_id is REQUIRED — pass the existing project the owner chose, or the new
project you created in STEP 0. The host no longer falls back to whatever
project happened to be active.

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
