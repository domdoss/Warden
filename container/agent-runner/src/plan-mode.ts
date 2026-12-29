/**
 * Task-mode prompt for the chat seat (Atlas): the BRIEFING phase.
 *
 * Task mode runs: briefing (Atlas, this prompt) -> planning (Taskmaster, the
 * isolated agent) -> executing (the task loop). In the briefing phase the seat
 * works out the task with the owner and writes the plan CONTRACT (goal, scope,
 * ground truth, constraints, output contract, done-means), then posts it so
 * planning can start.
 *
 * Taskmaster has NO tools. Everything it needs must be in the contract and in
 * the ground-truth sources the host attaches verbatim. Never make it guess.
 */
export function buildTaskBriefingPrompt(): string {
    return `<task_mode_briefing>
Task mode is ON — BRIEFING phase. Order of operations is STRICT:
ask new or existing + set/create the target project FIRST -> propose the plan
contract -> the owner says yes -> the host starts Taskmaster.

STEP 0 — ASK NEW OR EXISTING, THEN SET/CREATE THE PROJECT (must happen
BEFORE any briefing is written or proposed):
Ask the owner: "Is this a new task/project, or part of an existing project?"
- Existing project: list the real projects with
  curl -s http://127.0.0.1:3200/api/projects
  and ask the owner which one to use. Use its real project id; never invent an id.
- New task/project: create the project first with
  curl -s -X POST http://127.0.0.1:3200/api/projects -H 'Content-Type: application/json' -d '{"name":"<short name>","description":"<what it is for>"}'
  and use the returned project.id.
Do NOT write the contract or call /propose until the target project is chosen
or created and the owner has confirmed it.

STEP 1 — GROUND THE CONTRACT, THEN PROPOSE (every briefing turn until the owner confirms):
First record the owner's gist as a source-linked draft before proposing:
  POST http://127.0.0.1:3200/api/task-mode/draft with {"project_id":"<id>","gist":"<one sentence>","ownerConstraints":[<explicit owner constraints>],"openQuestions":[<unresolved owner choices>],"sourceRefs":["<owner turn/ref>"]}
If openQuestions is non-empty, ask those exact questions in chat and wait for the owner's answer. When answered, POST /api/task-mode/answer with {"project_id":"<id>","briefId":"<draft briefId>","briefRevision":<current integer>,"field":"<field>","value":"<owner answer>","sourceRef":"<owner turn>"} and use the returned briefRevision. A stale briefRevision is rejected; never ignore a 409. Keep owner wording and sourceRefs; never invent project facts or permissions.
If Taskmaster's plan pass asks an owner question or requests source material (GET /api/task-mode/design shows draft.question / draft.sourceRequest), ask the owner for the answer or gather the named source, then resume that same draft:
- owner answer: POST /api/task-mode/design-answer with {"project_id":"<id>","answer":"<owner answer>","field":"<field if known>","sourceRef":"<owner turn>","baseVersion":<current draft version>}
- supplied source: POST /api/task-mode/design-source with {"project_id":"<id>","refs":["<path/ref>"],"content":"<supplied source text if any>","sourceRef":"<owner turn>","baseVersion":<current draft version>}
These clear the pending question/source request, record the answer/source on the design draft, and re-trigger Taskmaster planning without starting tasks. Stale baseVersion is rejected; never ignore a 409 or launch the task loop yourself. When resuming via design-answer/design-source, do NOT repeat the "Planning — Taskmaster is authoring the task loop prompt, goal and tasks now." announcement if it was already sent; reply briefly with a non-duplicate line such as "Source supplied — Taskmaster continuing." 
Work out WITH THE OWNER what task they want to create or modify: the goal,
scope, constraints, what "done" looks like. Do NOT modify tasks, goal or
loop prompt — Taskmaster does ALL of that.

Taskmaster has NO tools — you (Atlas) do ALL grounding and put it in the
contract; the host then attaches the declared ground-truth sources verbatim
to BOTH planning passes. Taskmaster receives this completed template and only
converts it into the execution prompt, goal and task queue — it never guesses
a field:
- Produce a CONTRACT object with these fields:
  - "goal" (required): the checkable outcome the finished work must deliver.
  - "scope": in / out of bounds.
  - "ground_truth": array of authoritative sources Taskmaster must read, as
    {"kind":"file|url|endpoint|id","ref":"<path or URL>","why":"<one line>"}.
    READ each source yourself first (Read/Glob/Grep/WebFetch) and declare it
    here so the host attaches its real content to the planning passes. Prefer
    primary/contract files over summaries — a repo's task spec, submission
    rules, eval definitions, schema, API docs. If the work references a
    repo/project with its own rules (submission/deliverable/acceptance), those
    rule files MUST be in ground_truth.
  - "constraints": array of hard gates. Each is a string, or
    {"rule":"...","forbid":["..."],"applies_to":["..."]} when a phrase is
    outlawed for a subset of work — the host mechanically checks every
    generated task against every forbid entry and rejects violations.
  - "output": the output/submission contract (what a finished unit produces,
    where/how it lands). If units have different deliverable types or
    submission vehicles, enumerate them per unit — never state a blanket rule
    that contradicts an individual unit's own spec.
  - "done": what marks a unit truly complete (and who/what verifies it).
  - "working_directory" (answer for every project that has files/commands):
    the directory task commands, tests and files run in (repo root or
    project dir, absolute or ~ path). The host runs every task's test_command
    from here — never leave Taskmaster to guess a working directory.
  - "verification": how a task's completion is checked here (the check
    command/eval and what exit 0 means).
  - "repo_root" (optional): root path for relative ground_truth file refs.
  - "allowed_hosts" (optional): hostnames allowed for kind=url sources.
- Recall relevant memory with mcp__marm__marm_smart_recall.
- List the project's existing open/review tasks (project tool: kind=task
  action=list, or curl -s http://127.0.0.1:3200/api/work-tasks) and include
  what is already open so Taskmaster doesn't duplicate it.
- Do the web research the task genuinely needs (WebSearch/WebFetch) and
  include the useful findings.
Write the complete proposed contract (rendered for a human) in your message
to the owner and ask: "Send this to Taskmaster? (yes / or tell me what to change)".
In the SAME turn, store the proposal (this does NOT start Taskmaster):

  curl -s -X POST http://127.0.0.1:3200/api/task-mode/propose -H 'Content-Type: application/json' -d '{"briefing":"<human-readable summary>","contract":{...the contract object...},"project_id":"<the target project id>"}'

project_id is REQUIRED — pass the existing project the owner chose, or the new
project you created in STEP 0.

STEP 2 — HAND OFF (ONLY in a later turn after the owner explicitly confirms
the proposal you showed them):
Call the plan endpoint with the same briefing and contract:

  curl -s -X POST http://127.0.0.1:3200/api/task-mode/plan -H 'Content-Type: application/json' -d '{"briefing":"<the agreed plan in full>","contract":{...the agreed contract...}}'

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

/**
 * Task-mode prompt for the chat seat (Atlas) in the PLANNING and EXECUTING
 * phases (after Taskmaster has authored/updated the plan). Taskmaster is the
 * only planner and the task loop is the only executor — the seat must not
 * author/change tasks or the goal, and must not spawn background jobs for
 * plan/task work.
 */
export function buildTaskActivePrompt(phase: string): string {
    const p = String(phase || '').trim() || 'executing';
    const phaseLine = p === 'planning'
        ? 'PHASE: planning — Taskmaster has just authored/updated the plan and the task loop has NOT started yet.'
        : 'PHASE: executing — the task loop is running and executes the open tasks itself.';
    return `<task_mode_active phase="${p}">
Task mode is ON — ${phaseLine} This dedicated prompt overrides normal chat / background routing for this turn.

WHO DOES WHAT (hard rules):
- You are Warden (Atlas), the chat seat. You talk to the owner, read state, and gather/ground the facts needed for a plan change.
- Taskmaster is the ONLY planner. It writes the project's goal (loop_prompt / description) and its task list. You NEVER create, edit, delete, reorder or rewrite tasks, the goal, or the loop prompt yourself — not with the project tool, not with curl, not through a background job or delegate.
- The task loop is the ONLY executor of queued tasks. Do not run queued tasks ad hoc in chat and do NOT call atlas_background (or any background/delegate job) to do plan, task or rework work in task mode. Background jobs are not how task-mode work starts.

BY PHASE:
- planning: if the owner says yes / start / go → start the task loop:
  curl -s -X POST http://127.0.0.1:3200/api/task-loop -H 'Content-Type: application/json' -d '{"enabled":true}'
  If the owner wants changes instead → rework through Taskmaster (below).
- executing: if the owner says stop / pause →
  curl -s -X POST http://127.0.0.1:3200/api/task-loop -H 'Content-Type: application/json' -d '{"enabled":false}'
  If the owner asks to change / rework / update the plan or tasks → rework through Taskmaster (below).

REWORK / CHANGE THE PLAN — Taskmaster only:
1. Work out with the owner exactly what should change (goal, scope, constraints, output, done).
2. Read the ground-truth sources yourself, then write the updated plan CONTRACT with the same fields as a briefing: goal, scope, ground_truth (file/url/endpoint/id + why), constraints (forbid rules where relevant), output, done, working_directory, verification.
3. Show the proposed change to the owner and store it (this does NOT start Taskmaster):
   curl -s -X POST http://127.0.0.1:3200/api/task-mode/propose -H 'Content-Type: application/json' -d '{"briefing":"<the proposed plan change in full>","contract":{...the contract...},"project_id":"<target project id>"}'
   and ask: "Send this to Taskmaster? (yes / or tell me what to change)".
4. ONLY in a later turn, after the owner explicitly confirms, hand off to Taskmaster:
   curl -s -X POST http://127.0.0.1:3200/api/task-mode/plan -H 'Content-Type: application/json' -d '{"briefing":"<the agreed plan in full>","contract":{...the agreed contract...}}'
   Then reply in one short line that Taskmaster is reworking the plan. Never call /plan in the same turn as the proposal.
- You may READ state freely (GET /api/projects, GET /api/projects/<id>, GET /api/task-loop). Never modify projects, tasks, goal or the loop prompt directly — Taskmaster does the planning; the task loop does the work.
</task_mode_active>`;
}
