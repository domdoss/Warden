/**
 * Host-owned verification rules shared by Taskmaster planning, reassessment
 * and normalisation of existing queue rows. One source defines the check that
 * proves a task; worker descriptions must not contradict their test_command.
 */
export type TaskKind = 'docs' | 'incremental' | 'final';

export interface TaskVerificationInput {
  title?: string;
  description?: string;
  test_command?: string | null;
}

export interface TaskVerificationResult {
  kind: TaskKind;
  description: string;
  test_command: string | null;
  changed: boolean;
}

const FULL_SUITE = /\bnpm\s+(?:run\s+)?test\b|(?:npx\s+)?vitest\s+run\s+tests\/kingdom(?:\s+--maxWorkers=\d+)?(?:\s|$)/i;
const FULL_SEGMENT = /^(?:npx\s+)?vitest\s+run\s+tests\/kingdom(?:\s|$)|^npm\s+(?:run\s+)?test$/i;
const DOCS_TITLE = /\b(?:doc|docs|documentation|roadmap|report|read[- ]?only|inspect|audit|locate|verify gates|confirmation gate|playtest)\b/i;
const FINAL_TITLE = /\b(?:end[- ]to[- ]end|final report|final verification|full suite|verification run|scenario and capture)\b/i;

export function classifyTaskKind(input: TaskVerificationInput): TaskKind {
  const title = String(input.title || '');
  const desc = String(input.description || '');
  const cmd = String(input.test_command || '').trim();
  if (FINAL_TITLE.test(title) || FINAL_TITLE.test(desc)) return 'final';
  if (DOCS_TITLE.test(title) || DOCS_TITLE.test(desc) || /^test\s+-[sf]\b/i.test(cmd)) return 'docs';
  return 'incremental';
}

function stripSuiteSegments(cmd: string): string {
  return cmd
    .split(/\s*&&\s*/)
    .map((x) => x.trim())
    .filter((x) => x && !FULL_SEGMENT.test(x))
    .join(' && ');
}

export function normalizeTaskVerification(input: TaskVerificationInput): TaskVerificationResult {
  const kind = classifyTaskKind(input);
  const title = String(input.title || '');
  const desc0 = String(input.description || '');
  const cmd0 = typeof input.test_command === 'string' ? input.test_command.trim() : (input.test_command ?? null);
  let description = desc0;
  let test_command: string | null = cmd0 ? String(cmd0) : null;

  if (kind === 'docs') {
    // Documentation/inspection tasks: no full-suite instruction in prose or command.
    description = desc0
      .replace(/\b(?:run|execute)\s+(?:the\s+)?(?:full\s+)?npm\s+test\b(?:\s+and\s+(?:run\s+)?npm\s+run\s+build)?\.?/gi, 'verify the declared artifact check and build')
      .replace(/\b(?:and\s+)?(?:the\s+)?full\s+(?:test\s+)?suite\b/gi, 'the declared artifact check')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!description) description = desc0;
    if (test_command && FULL_SUITE.test(test_command)) {
      const stripped = stripSuiteSegments(test_command);
      if (stripped) {
        test_command = stripped;
      } else {
        const file = /([A-Za-z0-9_./-]+\.(?:md|txt|json))/i.exec(`${title} ${desc0}`)?.[1];
        test_command = file ? `test -s ${file}` : null;
      }
    }
  } else if (kind === 'incremental') {
    // Incremental units own targeted tests + build; never a full suite.
    if (test_command && FULL_SUITE.test(test_command)) {
      const stripped = stripSuiteSegments(test_command);
      test_command = stripped || 'npm run build';
    }
    description = desc0
      .replace(/\b(?:run|execute)\s+(?:the\s+)?(?:full\s+)?npm\s+test\b/gi, 'run the declared Host check')
      .replace(/\b(?:and\s+)?(?:the\s+)?full\s+(?:test\s+)?suite\b/gi, 'the declared Host check')
      .replace(/\b(?:full\s+gates|full\s+test\s+suite)\b/gi, 'the declared Host check')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!description) description = desc0;
  }
  const changed = description !== desc0 || test_command !== (cmd0 ? String(cmd0) : null);
  return { kind, description, test_command, changed };
}
