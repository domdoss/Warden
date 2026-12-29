/**
 * Definition-of-done checklist + completion evidence.
 *
 * Evidence discipline borrowed from the BC-AI ADR 0021 review process:
 * every task must declare what would count as proof BEFORE it starts, item by
 * item, with an honest "n/a: <reason>" where a proof does not apply. The task
 * loop refuses to start tasks without a valid checklist, and only marks a task
 * completed when the worker reports concrete evidence for every checklist item
 * AND the host test gate (if any) passes.
 *
 * Stored on user_work_tasks as JSON arrays:
 *   definition_of_done: [{"criterion":"...","proof":"test_command / file / observation / n/a: reason"}]
 *   completion_evidence: [{"criterion":"...","evidence":"..."}]
 */
import { createHash } from 'crypto';

export interface DefinitionOfDoneItem {
  criterion: string;
  proof: string;
  /** Stable requirement ID derived from the criterion meaning/text. */
  id?: string;
}

export interface CompletionEvidenceItem {
  id?: string;
  criterion: string;
  evidence: string;
}

/** Stable requirement ID for a criterion; survives revisions when wording is kept. */
export function requirementIdFor(criterion: string): string {
  const norm = String(criterion || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return 'req-' + createHash('sha1').update(norm).digest('hex').slice(0, 12);
}

export function doneRequirementIds(items: DefinitionOfDoneItem[]): string[] {
  return [...new Set(items.map((it) => it.id || requirementIdFor(it.criterion)))];
}

export interface DefinitionOfDoneParse {
  ok: boolean;
  items: DefinitionOfDoneItem[];
  json: string;
  error?: string;
}

const SEPARATORS = [' — ', ' – ', ' -- ', ' - ', ' :: ', ' | ', ' => '];

function cleanLine(s: unknown): string {
  return String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
}

function stripBullet(s: string): string {
  return s
    .replace(/^\s*(?:[-*•]\s*)?\[[ xX]?\]\s*/, '')
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')
    .trim();
}

function checkProof(proof: string): string | null {
  const p = cleanLine(proof);
  if (!p) return 'missing proof';
  const low = p.toLowerCase();
  if (/^(?:tbd|todo)\b/.test(low)) {
    return "proof placeholder 'tbd/todo' is not concrete proof";
  }
  if (/^(?:n\/?a|na|none|not applicable)\b/.test(low)) {
    const rest = p.replace(/^(?:n\/?a|na|none|not applicable)\b/i, '').replace(/^[\s:;,.()\-–—]+/, '').trim();
    if (rest.length < 3) {
      return "proof 'n/a' needs a reason, e.g. 'n/a: docs-only change'";
    }
  }
  return null;
}

function itemFromString(raw: string): { ok: boolean; item?: DefinitionOfDoneItem; error?: string } {
  const line = stripBullet(cleanLine(raw));
  if (!line) return { ok: false, error: 'empty checklist item' };
  const sep = SEPARATORS.find((s) => line.includes(s));
  if (!sep) {
    return {
      ok: false,
      error: `checklist item "${line.slice(0, 80)}" needs "<criterion> — <proof>" (use an em dash " — " or " -- ")`,
    };
  }
  const idx = line.indexOf(sep);
  const criterion = line.slice(0, idx).trim();
  const proof = line.slice(idx + sep.length).trim();
  if (!criterion) return { ok: false, error: 'checklist item has an empty criterion' };
  const proofErr = checkProof(proof);
  if (proofErr) return { ok: false, error: `checklist item "${criterion.slice(0, 80)}": ${proofErr}` };
  return { ok: true, item: { criterion, proof, id: requirementIdFor(criterion) } };
}

function itemFromUnknown(raw: unknown): { ok: boolean; item?: DefinitionOfDoneItem; error?: string } {
  if (typeof raw === 'string') return itemFromString(raw);
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    const criterion = cleanLine(
      o.criterion ?? o.item ?? o.requirement ?? o.check ?? o.task ?? o.done_when ?? o.title ?? '',
    );
    let proof = cleanLine(
      o.proof ?? o.evidence ?? o.verification ?? o.check ?? o.verified_by ?? o.how ?? '',
    );
    if (!criterion) {
      return { ok: false, error: 'checklist object has an empty criterion' };
    }
    const proofErr = checkProof(proof);
    if (proofErr) return { ok: false, error: `checklist item "${criterion.slice(0, 80)}": ${proofErr}` };
    const explicitId = typeof (o.id ?? o.requirement_id ?? o.requirementId) === 'string'
      ? cleanLine(o.id ?? o.requirement_id ?? o.requirementId) : '';
    return { ok: true, item: { criterion, proof, id: explicitId || requirementIdFor(criterion) } };
  }
  return { ok: false, error: 'checklist item must be a string or object' };
}

function parseItems(raw: unknown, depth = 0): DefinitionOfDoneParse {
  if (raw === null || raw === undefined) {
    return { ok: false, items: [], json: '', error: 'definition_of_done is missing' };
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      return { ok: false, items: [], json: '', error: 'definition_of_done is empty — declare at least one criterion with proof (or n/a: reason)' };
    }
    const items: DefinitionOfDoneItem[] = [];
    for (const entry of raw) {
      const r = itemFromUnknown(entry);
      if (!r.ok || !r.item) return { ok: false, items: [], json: '', error: r.error };
      items.push(r.item);
    }
    return { ok: true, items, json: JSON.stringify(items) };
  }
  if (typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    // Allow {items:[...]} / {definition_of_done:[...]} shapes.
    const inner = o.items ?? o.definition_of_done ?? o.checklist;
    if (inner !== undefined && depth < 3) return parseItems(inner, depth + 1);
    const r = itemFromUnknown(o);
    if (!r.ok || !r.item) return { ok: false, items: [], json: '', error: r.error };
    return { ok: true, items: [r.item], json: JSON.stringify([r.item]) };
  }
  if (typeof raw === 'string') {
    const text = cleanLine(raw);
    if (!text || text === '[]' || text === '{}') {
      return { ok: false, items: [], json: '', error: 'definition_of_done is empty — declare at least one criterion with proof (or n/a: reason)' };
    }
    // JSON array/object string.
    if (text.startsWith('[') || text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        return parseItems(parsed, depth + 1);
      } catch {
        /* fall through to line parsing */
      }
    }
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) {
      return { ok: false, items: [], json: '', error: 'definition_of_done is empty' };
    }
    const items: DefinitionOfDoneItem[] = [];
    for (const line of lines) {
      const r = itemFromString(line);
      if (!r.ok || !r.item) return { ok: false, items: [], json: '', error: r.error };
      items.push(r.item);
    }
    return { ok: true, items, json: JSON.stringify(items) };
  }
  return { ok: false, items: [], json: '', error: 'definition_of_done must be a string or array' };
}

export function parseDefinitionOfDone(raw: unknown): DefinitionOfDoneParse {
  return parseItems(raw);
}

export function formatDefinitionOfDoneForPrompt(items: DefinitionOfDoneItem[]): string {
  return items
    .map((it, i) => `${i + 1}. ${it.criterion} — proof: ${it.proof}`)
    .join('\n');
}

/** Remove the DONE_EVIDENCE line from worker prose before storing the summary. */
export function stripDoneEvidenceLine(content: string): string {
  return String(content || '')
    .replace(/^\s*DONE_EVIDENCE\s*:.*$/gim, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractJsonArrayAt(text: string, startIndex: number): any[] | null {
  let i = startIndex;
  while (i < text.length && /\s/.test(text[i])) i++;
  // Allow a markdown code fence after the label: DONE_EVIDENCE: ```json [...] ```
  if (text.startsWith('```', i)) {
    const lb = text.indexOf('[', i);
    const nl = text.indexOf('\n', i);
    // Skip the fence line/language token, then find the array.
    i = (nl !== -1 && lb !== -1 && nl < lb) ? nl + 1 : i + 3;
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text.startsWith('json', i)) i += 4;
    while (i < text.length && /\s/.test(text[i])) i++;
  }
  if (text[i] !== '[') return null;
  const start = i;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) {
        const candidate = text.slice(start, i + 1);
        try {
          const parsed = JSON.parse(candidate);
          return Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function extractDoneEvidence(content: string): CompletionEvidenceItem[] | null {
  const text = String(content || '');
  const re = /DONE_EVIDENCE\s*:/ig;
  const starts: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) starts.push(m.index + m[0].length);
  // Only the final DONE_EVIDENCE record counts. A malformed final claim is
  // missing evidence — never fall back to an earlier claim from the transcript.
  if (!starts.length) return null;
  const arr = extractJsonArrayAt(text, starts[starts.length - 1]);
  if (!arr) return null;
  const out: CompletionEvidenceItem[] = [];
  for (const raw of arr) {
    if (typeof raw === 'string') {
      const line = cleanLine(raw);
      const sep = SEPARATORS.find((s) => line.includes(s));
      if (!sep) return null;
      const idx = line.indexOf(sep);
      const c = line.slice(0, idx).trim();
      const e = line.slice(idx + sep.length).trim();
      if (!c || !e) return null;
      out.push({ criterion: c, evidence: e });
    } else if (raw && typeof raw === 'object') {
      const o = raw as Record<string, unknown>;
      const criterion = cleanLine(o.criterion ?? o.item ?? o.check ?? '');
      const evidence = cleanLine(o.evidence ?? o.proof ?? o.result ?? o.observed ?? o.status ?? '');
      const id = cleanLine(o.id ?? o.requirement_id ?? o.requirementId ?? '');
      if (!criterion || !evidence) return null;
      out.push({ criterion, evidence, ...(id ? { id } : {}) });
    } else {
      return null;
    }
  }
  return out.length > 0 ? out : null;
}

function evidenceValueError(evidence: string): string | null {
  const e = cleanLine(evidence);
  if (!e) return 'missing evidence';
  const low = e.toLowerCase();
  if (/^(?:tbd|todo)\b/.test(low)) return "evidence placeholder 'tbd/todo' is not concrete evidence";
  if (/^(?:n\/?a|na|none|not applicable)\b/.test(low)) {
    const rest = e.replace(/^(?:n\/?a|na|none|not applicable)\b/i, '').replace(/^[\s:;,.()\-–—]+/, '').trim();
    if (rest.length < 3) return "evidence 'n/a' needs a reason";
  }
  return null;
}

/** Validate worker-reported evidence against the task's declared checklist. */
export function verifyDoneEvidence(
  items: DefinitionOfDoneItem[],
  evidence: CompletionEvidenceItem[] | null,
): { ok: boolean; error?: string; json?: string; items?: CompletionEvidenceItem[] } {
  if (!items.length) return { ok: false, error: 'task has no definition_of_done checklist' };
  if (!evidence || evidence.length === 0) {
    return {
      ok: false,
      error: 'missing DONE_EVIDENCE: [{"criterion":"...","evidence":"..."}] line in the worker final message',
    };
  }
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const byCriterion = new Map<string, string>();
  const byId = new Map<string, string>();
  for (const e of evidence) {
    const ev = cleanLine(e.evidence);
    const id = cleanLine(e.id ?? '');
    if (id) {
      const prior = byId.get(id);
      if (prior !== undefined && prior.trim() !== ev.trim()) {
        return { ok: false, error: `conflicting duplicate evidence for requirement ${id}` };
      }
      byId.set(id, ev);
    }
    const key = norm(e.criterion);
    if (!key) continue;
    const prior = byCriterion.get(key);
    if (prior !== undefined && prior.trim() !== ev.trim()) {
      return { ok: false, error: `conflicting duplicate evidence for item "${e.criterion.slice(0, 80)}"` };
    }
    byCriterion.set(key, ev);
  }
  const matched: CompletionEvidenceItem[] = [];
  for (const it of items) {
    const reqId = it.id || requirementIdFor(it.criterion);
    // Requirement-ID match first; fall back to unambiguous criterion-text match.
    let ev = byId.get(reqId);
    if (ev === undefined) ev = byCriterion.get(norm(it.criterion));
    if (ev === undefined) {
      return { ok: false, error: `missing evidence for requirement ${reqId} ("${it.criterion.slice(0, 80)}")` };
    }
    const err = evidenceValueError(ev);
    if (err) {
      return { ok: false, error: `item "${it.criterion.slice(0, 80)}": ${err}` };
    }
    matched.push({ id: reqId, criterion: it.criterion, evidence: cleanLine(ev) });
  }
  return { ok: true, json: JSON.stringify(matched), items: matched };
}

/**
 * Normalize an incoming definition_of_done field for storage. Empty/missing is
 * allowed at storage time (draft tasks), but non-empty malformed input throws.
 */
export function normalizeDefinitionOfDoneForStorage(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string' && !raw.trim()) return '';
  if (Array.isArray(raw) && raw.length === 0) return '';
  const parsed = parseDefinitionOfDone(raw);
  if (!parsed.ok) throw new Error(parsed.error || 'invalid definition_of_done');
  return parsed.json;
}

/** Format a stored checklist for one-line task summaries/notifications. */
export function definitionOfDoneCount(raw: unknown): number {
  const p = parseDefinitionOfDone(raw);
  return p.ok ? p.items.length : 0;
}
