---
name: deep-research
description: "Multi-source deep research pipeline — clarify, plan subtopics + queries, parallel researcher workers, gap review, and a cited markdown report. Use for exhaustive investigation ('deep research X', 'research X') that needs 10+ sources, coverage across perspectives, and a written report, not a quick answer."
---

# Deep Research

A deterministic pipeline that turns a research question into a cited markdown
report at `~/warden/research/<slug>.md`. One pipeline, three doors:

- **Research mode** (standalone): toggle -> START -> full pipeline -> report.
- **Plan mode**: a task whose `definition_of_done` is "research report exists"
  runs this pipeline as its worker body (report lands as the step's deliverable).
- **Chat**: `research X` / `deep research X` starts it as a background job;
  the report is posted on completion.

## Stages

1. **Clarify** — one turn to nail scope when the question is ambiguous.
2. **Plan** — decompose into 3–6 subtopics across distinct angles; each gets
   2–3 concrete search queries (STORM-style perspective coverage).
3. **Fan-out** — parallel researcher workers (bounded concurrency, one shared
   fast model). Each writes a notes file with inline citations + sources.
4. **Gap review** — check coverage; re-dispatch one round on holes.
5. **Write** — synthesize `~/warden/research/<slug>.md`: outline -> sections
   with inline `[1]` citations -> `## Sources` numbered list; state gaps.
6. **Deliver** — post the report into chat, attach the `.md`, register it as a
   deliverable. PDF only on request (`generate_pdf`).

## Grounding

The `web-research` skill is the citation/triangulation layer:

- Search first (2–3 phrasings; add the year for time-sensitive topics).
- Fetch the top sources; if a page is JS-rendered or empty, switch to
  `browser_navigate` + `browser_snapshot`.
- Triangulate every factual claim with 2+ independent sources; prefer primary
  sources (official docs, repos, papers) and check dates.
- Never invent a fact, quote, or URL — only what was actually fetched.
- State what you could NOT find; a stated gap is part of the answer.

## Output format

```markdown
# <report title>

## <section per subtopic>
- Finding with inline citation [1]
- ...

## Sources
1. <url> — what it established
2. ...
```

## Model routing

- Planner / gap review / writer: Vulkan (the capable model).
- Researcher workers: Atlas (the fast model), one shared instance, N logical
  workers in parallel.
