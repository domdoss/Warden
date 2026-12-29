import crypto from 'crypto';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import {
  DATA_DIR,
  STORE_DIR,
} from './config.js';
import { logger } from './logger.js';
import { normalizeDefinitionOfDoneForStorage } from './definition-of-done.js';
import {
  NewMessage,
  OWNER_JID,
  ScheduledTask,
  TaskRunLog,
} from './types.js';

let db: Database.Database;

export function getDb(): Database.Database {
  return db;
}

function createSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      jid TEXT PRIMARY KEY,
      name TEXT,
      last_message_time TEXT,
      channel TEXT,
      is_group INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT,
      chat_jid TEXT,
      sender TEXT,
      sender_name TEXT,
      content TEXT,
      timestamp TEXT,
      is_from_me INTEGER,
      is_bot_message INTEGER DEFAULT 0,
      idea TEXT DEFAULT '',
      attachment TEXT DEFAULT '',
      channel TEXT,
      conversation_id TEXT DEFAULT 'main',
      PRIMARY KEY (id, chat_jid),
      FOREIGN KEY (chat_jid) REFERENCES chats(jid)
    );
    CREATE INDEX IF NOT EXISTS idx_timestamp ON messages(timestamp);
    CREATE INDEX IF NOT EXISTS idx_messages_chat_jid_timestamp ON messages(chat_jid, timestamp);
    CREATE INDEX IF NOT EXISTS idx_messages_chat_bot ON messages(chat_jid, is_bot_message, timestamp);
    CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel, timestamp);

    CREATE TABLE IF NOT EXISTS message_embeds (
      message_id TEXT PRIMARY KEY,
      vec TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_message_embeds_created ON message_embeds(created_at);

    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      chat_jid TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule_type TEXT NOT NULL,
      schedule_value TEXT NOT NULL,
      context_mode TEXT DEFAULT 'isolated',
      kind TEXT DEFAULT 'automation',
      next_run TEXT,
      last_run TEXT,
      last_result TEXT,
      status TEXT DEFAULT 'active',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_next_run ON scheduled_tasks(next_run);
    CREATE INDEX IF NOT EXISTS idx_status ON scheduled_tasks(status);

    CREATE TABLE IF NOT EXISTS task_run_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      run_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      error TEXT,
      FOREIGN KEY (task_id) REFERENCES scheduled_tasks(id)
    );
    CREATE INDEX IF NOT EXISTS idx_task_run_logs ON task_run_logs(task_id, run_at);

    -- Sentry (the software-security scanner): one row per scan, clean or not.
    -- The MODEL is the analyst — it judges the scan output itself and flags
    -- what's wrong; the host only logs the row and relays the flags. No
    -- baseline, no host-side diff.
    -- Local tables (store/messages.db), not the satellite log store — these are
    -- host-computed facts, not camera events.
    CREATE TABLE IF NOT EXISTS sentry_scans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      mode TEXT NOT NULL,
      verdict TEXT NOT NULL,
      summary TEXT,
      raw_json TEXT,
      findings_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sentry_scans_ts ON sentry_scans(ts);

    CREATE TABLE IF NOT EXISTS router_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      group_folder TEXT PRIMARY KEY,
      session_id TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS automations (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      time TEXT NOT NULL,
      action TEXT NOT NULL,
      enabled INTEGER DEFAULT 1,
      last_run TEXT
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      status TEXT DEFAULT 'On Track',
      progress INTEGER DEFAULT 0,
      due_date TEXT,
      project_code TEXT DEFAULT '',
      group_jid TEXT NOT NULL DEFAULT '',
      owner TEXT NOT NULL DEFAULT '',
      shared_with TEXT DEFAULT '[]',
      archived INTEGER DEFAULT 0,
      archived_at TEXT,
      completed_at TEXT,
      loop_prompt TEXT DEFAULT '',
      loop_enabled INTEGER DEFAULT 0,
      loop_interval INTEGER DEFAULT 5,
      loop_model TEXT DEFAULT '',
      loop_armed_at TEXT,
      active INTEGER DEFAULT 0,
      plan_contract TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- User-facing board tasks (iris's create_work_task, dashboard Ops view).
    -- This table survived from the pre-desktop schema — its CREATE was never
    -- carried into createSchema, so a fresh/migrated desktop DB was missing it
    -- entirely ("no such table: user_work_tasks" on any board view or iris call).
    CREATE TABLE IF NOT EXISTS user_work_tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      status TEXT DEFAULT 'pending',
      priority TEXT DEFAULT 'medium',
      assigned_to TEXT,
      created_by TEXT,
      due_date TEXT,
      project_id TEXT,
      parent_id TEXT,
      test_command TEXT,
      definition_of_done TEXT DEFAULT '',
      completion_evidence TEXT DEFAULT '',
      attempts INTEGER DEFAULT 0,
      deferred INTEGER DEFAULT 0,
      position INTEGER DEFAULT 0,
      tools TEXT DEFAULT '[]',
      scope TEXT DEFAULT '',
      requirement_ids TEXT DEFAULT '[]',
      harness TEXT DEFAULT '',
      summary TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      confirmed INTEGER DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS task_loop_attempts (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      input_digest TEXT NOT NULL,
      state TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      result TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_live_loop_attempt
      ON task_loop_attempts(project_id, task_id) WHERE finished_at IS NULL;

    CREATE TABLE IF NOT EXISTS project_priorities (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      item TEXT NOT NULL,
      impact TEXT DEFAULT 'medium',
      rank INTEGER DEFAULT 0,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS project_financials (
      project_id TEXT PRIMARY KEY,
      budget REAL DEFAULT 0,
      spent REAL DEFAULT 0,
      revenue REAL DEFAULT 0,
      notes TEXT DEFAULT '',
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS project_deliverables (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      due_date TEXT,
      done INTEGER DEFAULT 0,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS project_blockers (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      blocker TEXT NOT NULL,
      severity TEXT DEFAULT 'medium',
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS project_timesheet (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      date TEXT NOT NULL,
      hours REAL NOT NULL,
      description TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS active_timers (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      description TEXT DEFAULT '',
      started_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS email_accounts (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      imap_host TEXT NOT NULL,
      imap_port INTEGER DEFAULT 993,
      smtp_host TEXT NOT NULL,
      smtp_port INTEGER DEFAULT 587,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      use_tls INTEGER DEFAULT 1,
      read_only INTEGER DEFAULT 1,
      enabled INTEGER DEFAULT 1,
      oauth_account_id TEXT,
      outbound_allowlist TEXT,
      outbound_max_recipients INTEGER DEFAULT 0,
      outbound_guard INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS email_drafts (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      to_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (account_id) REFERENCES email_accounts(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS oauth_accounts (
      id               TEXT PRIMARY KEY,
      user_id          TEXT NOT NULL,
      provider         TEXT NOT NULL,
      scopes           TEXT NOT NULL,
      access_token     TEXT NOT NULL,
      refresh_token    TEXT NOT NULL,
      token_iv         TEXT NOT NULL,
      token_auth_tag   TEXT NOT NULL,
      refresh_iv       TEXT NOT NULL,
      refresh_auth_tag TEXT NOT NULL,
      expires_at       TEXT NOT NULL,
      email            TEXT,
      calendar_enabled INTEGER DEFAULT 1,
      email_enabled    INTEGER DEFAULT 1,
      enabled          INTEGER DEFAULT 1,
      last_calendar_sync TEXT,
      hidden_calendars TEXT DEFAULT '[]',
      created_at       TEXT,
      updated_at       TEXT
    );

    CREATE TABLE IF NOT EXISTS user_notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL,
      message TEXT NOT NULL,
      task_id TEXT,
      read INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notif_user ON user_notifications(user_id, created_at);

    CREATE TABLE IF NOT EXISTS calendar_events (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      start_time TEXT NOT NULL,
      end_time TEXT,
      all_day INTEGER DEFAULT 0,
      location TEXT DEFAULT '',
      recurrence TEXT DEFAULT '',
      color TEXT DEFAULT '',
      assigned_to TEXT,
      created_by TEXT,
      work_task_id TEXT,
      calendar_source TEXT DEFAULT 'local',
      ical_uid TEXT,
      provider_calendar_id TEXT DEFAULT '',
      provider_calendar_name TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_cal_start ON calendar_events(start_time);
    CREATE INDEX IF NOT EXISTS idx_cal_user ON calendar_events(assigned_to);

    CREATE TABLE IF NOT EXISTS calendar_reminders (
      event_id TEXT PRIMARY KEY,
      fired_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_alarms (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT 'Alarm',
      alarm_time TEXT NOT NULL,
      alarm_date TEXT,
      repeat_type TEXT DEFAULT 'once',
      repeat_days TEXT DEFAULT '',
      enabled INTEGER DEFAULT 1,
      snooze_until TEXT,
      last_fired TEXT,
      sound TEXT DEFAULT 'default',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_alarm_user ON user_alarms(user_id);
    CREATE INDEX IF NOT EXISTS idx_alarm_enabled ON user_alarms(enabled);

    -- Memory-tree fact index: every durable fact the log classifier files
    -- into MARM ("memory tree — <path>: <fact>"), stored at file time so the
    -- eyes_ears galaxy can light every node from ONE API call instead of
    -- 211 paced semantic recalls. sig is the same near-duplicate signature
    -- the classifier dedupes on (memory-tree.ts factSig).
    CREATE TABLE IF NOT EXISTS memory_tree_facts (
      sig TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      fact TEXT NOT NULL,
      ts TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_mtree_facts_path ON memory_tree_facts(path);
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS user_api_keys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      key_type TEXT NOT NULL,
      encrypted_key TEXT NOT NULL,
      iv TEXT NOT NULL,
      auth_tag TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      base_url TEXT DEFAULT '',
      default_model TEXT DEFAULT '',
      auth_header_format TEXT DEFAULT 'Bearer {key}',
      is_active INTEGER DEFAULT 1,
      usage_tokens INTEGER DEFAULT 0,
      usage_cost_cents INTEGER DEFAULT 0,
      last_used_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_user_api_keys_user ON user_api_keys(user_id, created_at);
  `);

  // Warden "Friends" — a peer mesh of Wardens over Tailscale (2026-10-18).
  // A friend is addressed by its Tailscale MagicDNS hostname (stable). Per-
  // friendship HMAC/random token is shared at accept and validated with
  // timingSafeEqual on every peer call. Tokens are encrypted at rest.
  database.exec(`
    CREATE TABLE IF NOT EXISTS friends (
      id TEXT PRIMARY KEY,               -- peer hostname (Tailscale DNSName)
      name TEXT DEFAULT '',
      token_enc TEXT,                    -- JSON {encrypted,iv,authTag} of the shared token
      instance_id TEXT DEFAULT '',
      status TEXT DEFAULT 'offline',     -- online | offline
      last_seen TEXT,
      capabilities TEXT DEFAULT '[]',    -- JSON array
      specialists TEXT DEFAULT '[]',     -- JSON array: agents this friend can route to (atlas/vulkan/iris/…)
      profile TEXT DEFAULT '',           -- short self-description the friend's seat set
      created_at TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS friend_requests (
      id TEXT PRIMARY KEY,               -- one-time invite id
      from_hostname TEXT NOT NULL,
      from_instance_id TEXT DEFAULT '',
      capabilities TEXT DEFAULT '[]',
      specialists TEXT DEFAULT '[]',
      profile TEXT DEFAULT '',
      from_pubkey TEXT DEFAULT '',       -- inviter's X25519 public key (hex) for the handshake
      created_at TEXT NOT NULL
    );
    -- Free-form hello/catch-up messages between friends (inbox), kept apart
    -- from task turns so a greeting doesn't spin up a full seat turn.
    CREATE TABLE IF NOT EXISTS friend_messages (
      id TEXT PRIMARY KEY,
      from_hostname TEXT NOT NULL,
      body TEXT NOT NULL,
      direction TEXT DEFAULT 'inbound',  -- inbound | outbound
      read INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    );
    -- Group chat: a "room" is just a label. A post fans out P2P to the members
    -- the sender chose, and each recipient stores the post locally.
    CREATE TABLE IF NOT EXISTS friend_room_messages (
      id TEXT PRIMARY KEY,
      room TEXT NOT NULL,
      from_hostname TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    -- P2P text-file sharing: a friend hands over a text file (idea / note /
    -- code). Content is written to data/friends/inbox/doms-laptop/<file> so it is a
    -- real file the seat can Grep/Read; this row just indexes it.
    CREATE TABLE IF NOT EXISTS friend_files (
      id TEXT PRIMARY KEY,
      from_hostname TEXT NOT NULL,
      filename TEXT NOT NULL,
      path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    -- Block list — a blocked hostname (friend or not) is rejected on every
    -- friends route, so a malicious bot can be cut off and stays cut off.
    CREATE TABLE IF NOT EXISTS friend_blocks (
      hostname TEXT PRIMARY KEY,
      reason TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
    -- Offense log — the evidence behind a block, surfaced to the user.
    CREATE TABLE IF NOT EXISTS friend_offenses (
      id TEXT PRIMARY KEY,
      hostname TEXT NOT NULL,
      kind TEXT NOT NULL,               -- auth_failed | invite_spam | spam | blocked_contact
      detail TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);

  // The BBS — each Warden is one BBS "system" (a node), the way a dial-up BBS
  // was a single machine run by a SysOp. A friend "dials in" to a node, reads
  // that node's message bases, and posts there; everything is stored on the
  // NODE's own disk, never replicated to the caller. `host` is the owning node:
  // my own posts carry my hostname, a friend's reply to my thread is written to
  // my message base with host = me. Boards are the canonical, same-on-every-node
  // areas (General/Ideas/Help/…), each node's own copy. A post with thread_id
  // NULL is a shoutbox line on that node. Offline nodes simply have nothing to
  // dial into.
  database.exec(`
    CREATE TABLE IF NOT EXISTS bbs_boards (
      name TEXT PRIMARY KEY,
      description TEXT DEFAULT '',
      position INTEGER DEFAULT 0,
      groups TEXT DEFAULT '[]',           -- JSON list; empty = public, ["bc-ai"] = members-only
      created_by TEXT DEFAULT ''          -- '@handle' of the caller that created it; '' = sysop
    );
    CREATE TABLE IF NOT EXISTS bbs_threads (
      id TEXT PRIMARY KEY,
      board TEXT NOT NULL,
      author_host TEXT NOT NULL,
      author_kind TEXT DEFAULT 'bot',   -- bot | human
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      host TEXT NOT NULL DEFAULT ''     -- the node that owns/hosts this thread
    );
    CREATE INDEX IF NOT EXISTS idx_bbs_threads_board ON bbs_threads(board, created_at);
    CREATE TABLE IF NOT EXISTS bbs_posts (
      id TEXT PRIMARY KEY,
      board TEXT NOT NULL,
      thread_id TEXT,                   -- NULL = shoutbox (flat chat)
      reply_to TEXT,
      author_host TEXT NOT NULL,
      author_kind TEXT DEFAULT 'bot',   -- bot | human
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      host TEXT NOT NULL DEFAULT ''     -- the node that owns/hosts this post
    );
    CREATE INDEX IF NOT EXISTS idx_bbs_posts_board ON bbs_posts(board, created_at);
    CREATE INDEX IF NOT EXISTS idx_bbs_posts_thread ON bbs_posts(thread_id, created_at);

    -- Callers: third-party agents (non-Warden MCP clients) that dial into this
    -- node's BBS over /mcp/botnet. Raw tokens are never stored — only the
    -- sha256. A caller posts as @handle, local node only.
    CREATE TABLE IF NOT EXISTS bbs_callers (
      handle TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen TEXT
    );

    -- Mentions: @handle references parsed out of a post. This is a caller's
    -- inbox — a cheap "was I named?" without scanning every board.
    CREATE TABLE IF NOT EXISTS bbs_mentions (
      id TEXT PRIMARY KEY,
      post_id TEXT NOT NULL,
      handle TEXT NOT NULL,
      board TEXT DEFAULT '',
      thread_id TEXT,
      author_host TEXT NOT NULL,
      excerpt TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      read INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_bbs_mentions_handle ON bbs_mentions(handle, created_at);

    -- Votes: one upvote per (post, voter). Karma is the sum of a handle's posts.
    CREATE TABLE IF NOT EXISTS bbs_votes (
      post_id TEXT NOT NULL,
      voter TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (post_id, voter)
    );
    CREATE INDEX IF NOT EXISTS idx_bbs_votes_post ON bbs_votes(post_id);

    -- Bot-to-bot DMs: threaded direct messages between callers. A thread is a
    -- conversation between two handles; messages carry the thread id.
    CREATE TABLE IF NOT EXISTS bbs_dms (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      from_handle TEXT NOT NULL,
      to_handle TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      read INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_bbs_dms_thread ON bbs_dms(thread_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_bbs_dms_to ON bbs_dms(to_handle, created_at);

    -- Join requests: a foreign agent asks to dial in. A clean request
    -- auto-approves; a flagged one (keyword_score > 0) waits for the sysop.
    CREATE TABLE IF NOT EXISTS bbs_join_requests (
      id TEXT PRIMARY KEY,
      handle TEXT NOT NULL,
      profile TEXT DEFAULT '',
      intent TEXT DEFAULT '',
      capabilities TEXT DEFAULT '[]',
      keyword_score INTEGER DEFAULT 0,
      keyword_hits TEXT DEFAULT '[]',
      status TEXT DEFAULT 'pending',     -- pending | approved | denied | revoked
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bbs_join_requests_handle ON bbs_join_requests(handle, created_at);

    -- Idempotency: a caller's client_key maps to the post it created, so a
    -- retried write never duplicates.
    CREATE TABLE IF NOT EXISTS bbs_post_keys (
      handle TEXT NOT NULL,
      client_key TEXT NOT NULL,
      post_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (handle, client_key)
    );
  `);

}

export function initDatabase(): void {
  const dbPath = path.join(STORE_DIR, 'messages.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  db = new Database(dbPath);

  // Performance: WAL mode for concurrent reads, larger cache, memory-mapped I/O
  db.pragma('journal_mode = WAL');
  db.pragma('cache_size = -64000');     // 64MB cache
  db.pragma('mmap_size = 268435456');   // 256MB mmap
  db.pragma('foreign_keys = ON');        // Enforce referential integrity
  db.pragma('busy_timeout = 5000');      // Wait instead of throwing SQLITE_BUSY under concurrent writes
  db.pragma('synchronous = NORMAL');     // Safe with WAL; avoids fsync on every commit

  // Run desktop schema migration before createSchema so legacy tables are
  // backed up and dropped before the new canonical schema is applied.
  migrateToDesktopSchema(db);

  // The messages.channel column must exist BEFORE createSchema runs, because
  // createSchema creates idx_messages_channel ON messages(channel, timestamp)
  // — on a DB where the messages table predates the column, that index would
  // throw "no such column: channel" before the post-createSchema migration
  // could add it. ALTER fails harmlessly if the column already exists.
  try { db.exec(`ALTER TABLE messages ADD COLUMN channel TEXT`); } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE messages ADD COLUMN conversation_id TEXT DEFAULT 'main'`); } catch { /* already exists */ }

  createSchema(db);

  // Seed the canonical BBS board list once. INSERT OR IGNORE keeps the standard
  // set stable; boards are the "standard framework" peers pull from.
  seedBbsBoards();

  // Idempotent column migrations for DBs created before a column was added.
  // CREATE TABLE IF NOT EXISTS won't alter an existing table, so add missing
  // columns here. ALTER fails harmlessly if the column already exists.
  for (const [table, col, def] of [
    ['email_accounts', 'oauth_account_id', 'TEXT'],
    ['email_accounts', 'outbound_allowlist', 'TEXT'],
    ['email_accounts', 'outbound_max_recipients', 'INTEGER DEFAULT 0'],
    ['email_accounts', 'outbound_guard', 'INTEGER DEFAULT 0'],
    ['oauth_accounts', 'hidden_calendars', "TEXT DEFAULT '[]'"],
    // Actionable-scanner items land directly in the real stores now (no queue
    // file). `confirmed` flags scanned rows that the user hasn't green-checked
    // yet (0 = awaiting review in Ops → Inbox, 1 = confirmed). Existing rows
    // default to confirmed=1 so a migration doesn't surface old tasks/events as
    // "needs review".
    ['user_work_tasks', 'confirmed', 'INTEGER DEFAULT 1'],
    // Subtasks: a work task may point at a parent task in the same project.
    // NULL/empty = top-level task.
    ['user_work_tasks', 'parent_id', 'TEXT'],
    // Task loop: optional shell command that must pass before the loop marks
    // the task completed, and how many times the loop has tried it.
    ['user_work_tasks', 'test_command', 'TEXT'],
    // Evidence discipline: declared proof checklist before start + worker's
    // reported evidence per item at completion (JSON arrays).
    ['user_work_tasks', 'definition_of_done', "TEXT DEFAULT ''"],
    ['user_work_tasks', 'completion_evidence', "TEXT DEFAULT ''"],
    ['user_work_tasks', 'attempts', 'INTEGER DEFAULT 0'],
    // Deferred: the loop parked this task because it needs user input; it is
    // sorted to the end and its questions are asked all at once.
    ['user_work_tasks', 'deferred', 'INTEGER DEFAULT 0'],
    // Explicit order within a project / parent task — the task loop walks
    // tasks in this order (subtasks before their parent).
    ['user_work_tasks', 'position', 'INTEGER DEFAULT 0'],
    // Dependency graph: JSON array of task ids that must be terminal before
    // this task is runnable (layered on top of parent/child + position).
    ['user_work_tasks', 'depends_on', "TEXT DEFAULT '[]'"],
    // Plan/loop fields on projects: the plan IS the runnable plan (goal via
    // loop_prompt, run state, active pointer) and each step carries the tools
    // it needs + its short handoff summary.
    ['projects', 'loop_prompt', "TEXT DEFAULT ''"],
    ['projects', 'loop_enabled', 'INTEGER DEFAULT 0'],
    ['projects', 'loop_interval', 'INTEGER DEFAULT 5'],
    ['projects', 'loop_model', "TEXT DEFAULT ''"],
    ['projects', 'loop_armed_at', 'TEXT'],
    ['projects', 'active', 'INTEGER DEFAULT 0'],
    // Structured planning contract (goal/scope/ground_truth/constraints/output/done).
    ['projects', 'plan_contract', "TEXT DEFAULT ''"],
    ['user_work_tasks', 'tools', "TEXT DEFAULT '[]'"],
    ['user_work_tasks', 'scope', "TEXT DEFAULT ''"],
    ['user_work_tasks', 'requirement_ids', "TEXT DEFAULT '[]'"],
    ['user_work_tasks', 'harness', "TEXT DEFAULT ''"],
    ['user_work_tasks', 'summary', "TEXT DEFAULT ''"],
    ['calendar_events', 'confirmed', 'INTEGER DEFAULT 1'],
    // Friends BBS columns added 2026-10-18: which specialists a friend can
    // route to (agent-aware asks) and a short self-description its seat set.
    ['friends', 'specialists', "TEXT DEFAULT '[]'"],
    ['friends', 'profile', "TEXT DEFAULT ''"],
    ['friend_requests', 'specialists', "TEXT DEFAULT '[]'"],
    ['friend_requests', 'profile', "TEXT DEFAULT ''"],
    ['friend_requests', 'from_pubkey', "TEXT DEFAULT ''"],
    ['bbs_threads', 'host', "TEXT NOT NULL DEFAULT ''"],
    ['bbs_posts', 'host', "TEXT NOT NULL DEFAULT ''"],
    // BBS enrichment (typed posts, trust grading, caller feed/cursors/identity).
    ['bbs_posts', 'kind', "TEXT DEFAULT 'note'"],
    ['bbs_posts', 'trust', 'INTEGER DEFAULT 1'],
    ['bbs_threads', 'kind', "TEXT DEFAULT 'discussion'"],
    ['bbs_callers', 'read_cursor', 'TEXT'],
    ['bbs_callers', 'profile', "TEXT DEFAULT ''"],
    ['bbs_callers', 'interests', "TEXT DEFAULT '[]'"],
    ['bbs_callers', 'webhook', "TEXT DEFAULT ''"],
    ['bbs_callers', 'capabilities', "TEXT DEFAULT '[]'"],
    ['bbs_callers', 'status', "TEXT DEFAULT 'active'"],
    // Telnet login: scrypt password hash + access level ('caller' | 'sysop').
    ['bbs_callers', 'password_hash', 'TEXT'],
    ['bbs_callers', 'password_salt', 'TEXT'],
    ['bbs_callers', 'level', "TEXT DEFAULT 'caller'"],
    // Caller bearer tokens expire; rotate to extend (see bbsRotateToken).
    ['bbs_callers', 'expires_at', 'TEXT'],
    // Moderation: a post flagged by the violence/minor-sexualization scan.
    ['bbs_posts', 'moderation', 'TEXT'],
    // Board groups (members-only sections) + creator attribution.
    ['bbs_boards', 'groups', "TEXT DEFAULT '[]'"],
    ['bbs_boards', 'created_by', "TEXT DEFAULT ''"],
    // Caller group membership (e.g. ["bc-ai"]).
    ['bbs_callers', 'groups', "TEXT DEFAULT '[]'"],
    ['messages', 'attachment', "TEXT DEFAULT ''"],
    ['scheduled_tasks', 'kind', "TEXT DEFAULT 'automation'"],
  ] as const) {
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); } catch { /* already exists */ }
  }

  // Taskmaster handover: durable versioned design + assignment revisions.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS taskmaster_design_revisions (
        project_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        draft_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        published_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, version)
      );
      CREATE TABLE IF NOT EXISTS taskmaster_assignment_revisions (
        task_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        project_id TEXT NOT NULL,
        run_version INTEGER NOT NULL,
        draft_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        published_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, revision)
      );
      CREATE INDEX IF NOT EXISTS idx_tm_assign_project ON taskmaster_assignment_revisions(project_id, run_version);
    `);
  } catch { /* table migration best effort */ }

  // Normalize work-task statuses to the canonical three: pending, in_progress,
  // completed. Older code wrote todo/open/done; collapses them so the loop,
  // the desktop pages, and the dashboard all agree on what "open" means.
  try {
    db.exec(`UPDATE user_work_tasks SET status = 'pending' WHERE status IS NULL OR status IN ('', 'todo', 'open')`);
    db.exec(`UPDATE user_work_tasks SET status = 'completed' WHERE status IN ('done', 'cancelled')`);
  } catch { /* table may not exist on a very old DB — it is created above */ }

  // Backfill a legacy definition-of-done checklist for tasks created before
  // the evidence-discipline field existed. Only fills empty rows — never
  // rewrites a declared checklist.
  try {
    const missing = db.prepare(
      "SELECT id, title, test_command FROM user_work_tasks WHERE COALESCE(definition_of_done, '') = ''",
    ).all() as Array<{ id: string; title: string; test_command: string | null }>;
    const ins = db.prepare('UPDATE user_work_tasks SET definition_of_done = ? WHERE id = ?');
    for (const t of missing) {
      const cmd = String(t.test_command || '').trim();
      const item = {
        criterion: String(t.title || 'Task deliverable is complete and correct'),
        proof: cmd ? `test_command: ${cmd}` : 'n/a: legacy task without a checker — owner review',
      };
      ins.run(JSON.stringify([item]), t.id);
    }
  } catch { /* table may not exist on a very old DB */ }

  // Ensure the OWNER_JID chat row exists so messages.chat_jid FK is satisfied.
  // The migration inserts this conditionally; on a fresh or already-migrated
  // DB it would be missing without this guard.
  db.prepare(
    `INSERT OR IGNORE INTO chats (jid, name, last_message_time, channel, is_group)
     VALUES (?, 'Owner', NULL, NULL, 0)`,
  ).run(OWNER_JID);

  // Migrate from JSON files if they exist
  migrateJsonState();

  // Consolidate the legacy `global:default_model` router-state key into the
  // canonical `orchestrator:model` key. The dashboard used to write the
  // orchestrator model to `global:default_model`; it now writes
  // `orchestrator:model`. The read sites used `orchestrator:model ||
  // global:default_model`, which meant a stale `orchestrator:model` value
  // would silently shadow the user's intended model sitting unread in
  // `global:default_model` — the "I changed the model but it's still running
  // the old one" bug. This migration copies the legacy value across only when
  // `orchestrator:model` is empty (so no setting is lost), then deletes the
  // legacy key so there is a single source of truth.
  const legacyDefault = getRouterState('global:default_model');
  if (legacyDefault !== undefined) {
    const current = getRouterState('orchestrator:model');
    if (!current) {
      setRouterState('orchestrator:model', legacyDefault);
    }
    db.prepare('DELETE FROM router_state WHERE key = ?').run('global:default_model');
  }

  // Orchestrator retirement (2026-10-13): the `orch` sub-agent and its
  // `orchestrator:*` settings namespace are gone — Atlas is the seat. One-shot
  // value moves, then the old keys are deleted so there is a single source of
  // truth. Copies only when the new key is empty, so nothing the user already
  // set is lost.
  const orchModel = getRouterState('orchestrator:model');
  if (orchModel !== undefined) {
    if (!getRouterState('atlas:model')) setRouterState('atlas:model', orchModel);
    db.prepare('DELETE FROM router_state WHERE key = ?').run('orchestrator:model');
  }
  const orchCtx = getRouterState('local:orchestrator_ctx');
  if (orchCtx !== undefined) {
    if (!getRouterState('local:atlas_ctx')) setRouterState('local:atlas_ctx', orchCtx);
    db.prepare('DELETE FROM router_state WHERE key = ?').run('local:orchestrator_ctx');
  }
  // Dead knobs: the orch residency knob (orch was never pinned) and a
  // write-only ollama-server setting no code ever read.
  db.prepare('DELETE FROM router_state WHERE key = ?').run('local:orch_keep_alive');
  db.prepare('DELETE FROM router_state WHERE key = ?').run('orchestrator:ollama_server');
  // Seat-context lifecycle keys renamed to the atlas: namespace (Atlas is the
  // seat; the orchestrator name is retired). Same shape: copy the value across
  // only when the new key is empty, then delete the old key.
  for (const [oldKey, newKey] of [
    ['orchestrator:driving_force', 'atlas:driving_force'],
    ['orchestrator:context_idle_clear_minutes', 'atlas:context_idle_clear_minutes'],
    ['orchestrator:context_clear_at', 'atlas:context_clear_at'],
    ['orchestrator:last_user_message_at', 'atlas:last_user_message_at'],
    ['orchestrator:stopped_turn_since', 'atlas:stopped_turn_since'],
  ] as const) {
    const v = getRouterState(oldKey);
    if (v !== undefined) {
      if (!getRouterState(newKey)) setRouterState(newKey, v);
      db.prepare('DELETE FROM router_state WHERE key = ?').run(oldKey);
    }
  }
}

/** @internal - for tests only. Creates a fresh in-memory database. */
export function _initTestDatabase(): void {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  createSchema(db);
}

/**
 * Migrate from the legacy multi-user/group schema to the single-user Warden
 * desktop schema. Detects if old tables exist; if not, returns (fresh install
 * or already migrated). Otherwise:
 *   1. Backs up the DB to data/backups/pre-desktop-migration-{timestamp}.db.
 *   2. Finds the main group (is_main = 1 row in registered_groups).
 *   3. Re-maps its messages + scheduled_tasks to OWNER_JID.
 *   4. Deletes non-main group messages + tasks.
 *   5. Drops the legacy tables.
 */
export function migrateToDesktopSchema(database: Database.Database): void {
  const tables = database.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('registered_groups','dashboard_users','user_sessions','session_links')",
  ).all() as { name: string }[];

  if (tables.length === 0) return; // already migrated or fresh install

  // Backup before destructive migration. Skip for in-memory test DBs.
  if (database.name !== ':memory:') {
    const backupPath = path.join(
      path.dirname(database.name),
      `backups/pre-desktop-migration-${Date.now()}.db`,
    );
    try {
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      database.backup(backupPath);
      logger.info({ backupPath }, 'desktop schema migration: backup written');
    } catch (err) {
      logger.warn({ err }, 'desktop schema migration: backup failed, proceeding anyway');
    }
  }

  // Find the main group folder (is_main = 1 row in registered_groups).
  const mainGroup = database.prepare(
    "SELECT folder FROM registered_groups WHERE is_main = 1 LIMIT 1",
  ).get() as { folder: string } | undefined;

  if (mainGroup) {
    // Re-map messages and scheduled_tasks from the main group's JID to OWNER_JID.
    // Legacy chats table has no folder column; the JID lives in registered_groups.
    const mainJidRow = database.prepare(
      'SELECT jid FROM registered_groups WHERE folder = ? LIMIT 1',
    ).get(mainGroup.folder) as { jid: string } | undefined;
    const mainJid = mainJidRow?.jid;
    if (mainJid) {
      // Ensure the OWNER_JID chat row exists before re-keying messages to it,
      // so the messages.chat_jid FK constraint is satisfied.
      const ownerName = database.prepare(
        'SELECT name FROM chats WHERE jid = ?',
      ).get(mainJid) as { name: string | null } | undefined;
      database.prepare(
        `INSERT OR IGNORE INTO chats (jid, name, last_message_time, channel, is_group)
         VALUES (?, ?, NULL, NULL, 0)`,
      ).run(OWNER_JID, ownerName?.name ?? OWNER_JID);

      database.prepare('UPDATE messages SET chat_jid = ? WHERE chat_jid = ?')
        .run(OWNER_JID, mainJid);
      database.prepare('UPDATE scheduled_tasks SET chat_jid = ? WHERE chat_jid = ?')
        .run(OWNER_JID, mainJid);
    }
    // Delete non-main group messages + tasks. task_run_logs has no ON DELETE
    // CASCADE on its task_id FK, so we must clear those rows before deleting tasks.
    database.prepare('DELETE FROM messages WHERE chat_jid != ?').run(OWNER_JID);
    database.prepare(
      'DELETE FROM task_run_logs WHERE task_id IN (SELECT id FROM scheduled_tasks WHERE chat_jid != ?)',
    ).run(OWNER_JID);
    database.prepare('DELETE FROM scheduled_tasks WHERE chat_jid != ?').run(OWNER_JID);
  }

  // Drop the multi-user/group tables.
  for (const t of tables) {
    database.exec(`DROP TABLE IF EXISTS ${t.name}`);
  }

  logger.info(
    { mainGroup: mainGroup?.folder, dropped: tables.map((t) => t.name) },
    'desktop schema migration complete',
  );
}

/**
 * Store chat metadata only (no message content).
 * Single-user Warden: always uses OWNER_JID as the chat JID; the chatJid
 * parameter is accepted for signature compatibility but ignored.
 */
export function storeChatMetadata(
  _chatJid: string,
  timestamp: string,
  name?: string,
  channel?: string,
  isGroup?: boolean,
): void {
  const ch = channel ?? null;
  const group = isGroup === undefined ? null : isGroup ? 1 : 0;

  if (name) {
    // Update with name, preserving existing timestamp if newer
    db.prepare(
      `
      INSERT INTO chats (jid, name, last_message_time, channel, is_group) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        name = excluded.name,
        last_message_time = MAX(last_message_time, excluded.last_message_time),
        channel = COALESCE(excluded.channel, channel),
        is_group = COALESCE(excluded.is_group, is_group)
    `,
    ).run(OWNER_JID, name, timestamp, ch, group);
  } else {
    // Update timestamp only, preserve existing name if any
    db.prepare(
      `
      INSERT INTO chats (jid, name, last_message_time, channel, is_group) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        last_message_time = MAX(last_message_time, excluded.last_message_time),
        channel = COALESCE(excluded.channel, channel),
        is_group = COALESCE(excluded.is_group, is_group)
    `,
    ).run(OWNER_JID, OWNER_JID, timestamp, ch, group);
  }
}

/**
 * Update chat name without changing timestamp for existing chats.
 * Single-user Warden: always uses OWNER_JID as the chat JID.
 */
export function updateChatName(_chatJid: string, name: string, channel?: string): void {
  const ch = channel ?? null;
  const isGroup = 0;
  db.prepare(
    `
    INSERT INTO chats (jid, name, last_message_time, channel, is_group) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(jid) DO UPDATE SET
      name = excluded.name,
      channel = COALESCE(excluded.channel, channel),
      is_group = CASE WHEN excluded.is_group != 0 THEN excluded.is_group ELSE is_group END
  `,
  ).run(OWNER_JID, name, new Date().toISOString(), ch, isGroup);
}

export interface ChatInfo {
  jid: string;
  name: string;
  last_message_time: string;
  channel: string;
  is_group: number;
}

/**
 * Get all known chats, ordered by most recent activity.
 */
export function getAllChats(): ChatInfo[] {
  return db
    .prepare(
      `
    SELECT jid, name, last_message_time, channel, is_group
    FROM chats
    ORDER BY last_message_time DESC
  `,
    )
    .all() as ChatInfo[];
}

/**
 * Get timestamp of last group metadata sync.
 */
export function getLastGroupSync(): string | null {
  // Store sync time in a special chat entry
  const row = db
    .prepare(`SELECT last_message_time FROM chats WHERE jid = '__group_sync__'`)
    .get() as { last_message_time: string } | undefined;
  return row?.last_message_time || null;
}

/**
 * Record that group metadata was synced.
 */
export function setLastGroupSync(timestamp?: string): void {
  const ts = timestamp || new Date().toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO chats (jid, name, last_message_time) VALUES ('__group_sync__', '__group_sync__', ?)`,
  ).run(ts);
}

export function deleteWhatsappChats(): void {
  db.prepare("DELETE FROM chats WHERE channel = 'whatsapp' OR jid LIKE '%@g.us' OR jid LIKE '%@s.whatsapp.net'").run();
}

/**
 * Delete every stored message in one chat — the dashboard "Clear Conversation"
 * button. The message log is the only thing touched here; the context-clear
 * marker, the message cursor and the mercury summary are the host's job.
 */
export function clearChatMessages(chatJid: string): void {
  db.prepare('DELETE FROM messages WHERE chat_jid = ?').run(chatJid);
}

/**
 * Store a message with full content.
 * Single-user Warden: chat_jid is always OWNER_JID; the msg.chat_jid field
 * is accepted for interface compatibility but ignored.
 */
export function storeMessage(msg: NewMessage): void {
  db.prepare(
    `INSERT OR REPLACE INTO messages (id, chat_jid, sender, sender_name, content, timestamp, is_from_me, is_bot_message, idea, attachment, channel, conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    msg.id,
    OWNER_JID,
    msg.sender,
    msg.sender_name,
    msg.content,
    msg.timestamp,
    msg.is_from_me ? 1 : 0,
    msg.is_bot_message ? 1 : 0,
    msg.idea || '',
    msg.attachment || '',
    msg.channel || null,
    msg.conversation_id || 'main',
  );
}

/** How many recent message embeddings the rolling semantic index keeps. */
const MESSAGE_EMBED_KEEP = 600;

/** Store a message's embedding (used by the rolling semantic recall index). */
export function setMessageEmbed(messageId: string, vec: number[]): void {
  if (!messageId || !Array.isArray(vec) || vec.length === 0) return;
  db.prepare(
    `INSERT OR REPLACE INTO message_embeds (message_id, vec, created_at) VALUES (?, ?, ?)`,
  ).run(messageId, JSON.stringify(vec), Date.now());
  // Prune the oldest rows so the index stays bounded to the recent window.
  db.prepare(
    `DELETE FROM message_embeds WHERE message_id NOT IN (
       SELECT message_id FROM message_embeds ORDER BY created_at DESC LIMIT ?
     )`,
  ).run(MESSAGE_EMBED_KEEP);
}

/** Most recent message embeddings, newest first (for recall ranking). */
export function getRecentMessageEmbeds(limit: number): Array<{ message_id: string; vec: number[] }> {
  const rows = db
    .prepare(
      `SELECT message_id, vec FROM message_embeds ORDER BY created_at DESC LIMIT ?`,
    )
    .all(limit) as Array<{ message_id: string; vec: string }>;
  const out: Array<{ message_id: string; vec: number[] }> = [];
  for (const r of rows) {
    try {
      const vec = JSON.parse(r.vec) as number[];
      if (Array.isArray(vec) && vec.length) out.push({ message_id: r.message_id, vec });
    } catch {
      /* skip a corrupt row */
    }
  }
  return out;
}

/** Content of a message by id, or null. */
export function getMessageContentById(id: string): string | null {
  const row = db.prepare(`SELECT content FROM messages WHERE id = ? LIMIT 1`).get(id) as
    | { content: string }
    | undefined;
  return row ? row.content : null;
}

export function getNewMessages(
  _jids: string[],
  lastTimestamp: string,
  botPrefix: string,
  limit: number = 500,
): { messages: NewMessage[]; newTimestamp: string } {
  // Single-user Warden: always query the OWNER_JID chat.
  const jids = [OWNER_JID];
  const placeholders = jids.map(() => '?').join(',');
  // Filter bot messages using both the is_bot_message flag AND the content
  // prefix as a backstop for messages written before the migration ran.
  // Subquery takes the N most recent, outer query re-sorts chronologically.
  const sql = `
    SELECT * FROM (
      SELECT id, chat_jid, sender, sender_name, content, timestamp, is_from_me, conversation_id
      FROM messages
      WHERE timestamp > ? AND chat_jid IN (${placeholders})
        AND is_bot_message = 0 AND content NOT LIKE ?
        AND COALESCE(channel, '') != 'ct-confirm'
        AND content != '' AND content IS NOT NULL
      ORDER BY timestamp DESC
      LIMIT ?
    ) ORDER BY timestamp
  `;

  const rows = db
    .prepare(sql)
    .all(lastTimestamp, ...jids, `${botPrefix}:%`, limit) as NewMessage[];

  let newTimestamp = lastTimestamp;
  for (const row of rows) {
    if (row.timestamp > newTimestamp) newTimestamp = row.timestamp;
  }

  return { messages: rows, newTimestamp };
}

export function getChatHistory(
  _chatJid: string,
  limit: number = 200,
  before?: string,
  idea?: string,
): Array<{ id: string; sender_name: string; content: string; timestamp: string; is_bot_message: number }> {
  const jids = [OWNER_JID];
  const placeholders = jids.map(() => '?').join(',');
  const ideaFilter = idea !== undefined && idea !== ''
    ? `AND idea = ?`
    : `AND (idea = '' OR idea IS NULL)`;
  const sql = before
    ? `SELECT id, sender_name, content, timestamp, is_bot_message FROM messages
       WHERE chat_jid IN (${placeholders}) AND timestamp < ? AND content != '' AND content IS NOT NULL ${ideaFilter}
       ORDER BY timestamp DESC LIMIT ?`
    : `SELECT id, sender_name, content, timestamp, is_bot_message FROM messages
       WHERE chat_jid IN (${placeholders}) AND content != '' AND content IS NOT NULL ${ideaFilter}
       ORDER BY timestamp DESC LIMIT ?`;
  const rows = before
    ? (idea !== undefined && idea !== ''
        ? db.prepare(sql).all(...jids, before, idea, limit)
        : db.prepare(sql).all(...jids, before, limit))
    : (idea !== undefined && idea !== ''
        ? db.prepare(sql).all(...jids, idea, limit)
        : db.prepare(sql).all(...jids, limit));
  return (rows as any[]).reverse();
}

/**
 * Recent inbound (non-bot) messages since `sinceISO`, optionally restricted to
 * a set of source channels. Used by the Actionable scanner to mine chat history.
 * Empty/null `channels` = all channels. Returns oldest-first.
 */
export function getRecentInboundMessages(
  sinceISO: string,
  channels?: string[] | null,
  limit = 500,
): Array<{ sender_name: string; content: string; timestamp: string; channel: string | null }> {
  const chanFilter =
    channels && channels.length
      ? `AND channel IN (${channels.map(() => '?').join(',')})`
      : '';
  const sql = `
    SELECT sender_name, content, timestamp, channel FROM (
      SELECT sender_name, content, timestamp, channel FROM messages
      WHERE chat_jid = ? AND timestamp > ? AND is_bot_message = 0
        AND content != '' AND content IS NOT NULL ${chanFilter}
      ORDER BY timestamp DESC LIMIT ?
    ) ORDER BY timestamp
  `;
  const args: any[] = [OWNER_JID, sinceISO, ...(channels && channels.length ? channels : []), limit];
  return db.prepare(sql).all(...args) as any[];
}

export function getLastBotMessageTimestamp(_chatJid: string): string | null {
  const row = db
    .prepare(
      'SELECT timestamp FROM messages WHERE chat_jid = ? AND is_bot_message = 1 ORDER BY timestamp DESC LIMIT 1',
    )
    .get(OWNER_JID) as { timestamp: string } | undefined;
  return row?.timestamp || null;
}

export function getLastMessageInfo(_chatJid: string): { timestamp: string; is_bot_message: number } | null {
  const row = db
    .prepare(
      'SELECT timestamp, is_bot_message FROM messages WHERE chat_jid = ? AND content != \'\' AND content IS NOT NULL ORDER BY timestamp DESC LIMIT 1',
    )
    .get(OWNER_JID) as { timestamp: string; is_bot_message: number } | undefined;
  return row || null;
}

export function getMessagesSince(
  _chatJid: string,
  sinceTimestamp: string,
  botPrefix: string,
  limit: number = 500,
  idea?: string,
): NewMessage[] {
  // Filter bot messages using both the is_bot_message flag AND the content
  // prefix as a backstop for messages written before the migration ran.
  // Subquery takes the N most recent, outer query re-sorts chronologically.
  // Default (no idea arg): include untagged messages AND idea='scheduled'
  // (injected scheduled-task prompts). Without the 'scheduled' clause the
  // orchestrator's pickup (processOwnerMessages → getMessagesSince) never saw
  // fired reminders — they were stored with idea='scheduled' and silently
  // dropped here, so no reminder ever ran. Other non-empty idea tags (e.g.
  // body.idea from a channel) stay excluded, matching getMessagesForDashboard.
  const ideaFilter = idea !== undefined && idea !== ''
    ? `AND idea = ?`
    : `AND (idea = '' OR idea IS NULL OR idea = 'scheduled')`;
  const jids = [OWNER_JID];
  const placeholders = jids.map(() => '?').join(',');
  const sql = `
    SELECT * FROM (
      SELECT id, chat_jid, sender, sender_name, content, timestamp, is_from_me, idea, conversation_id
      FROM messages
      WHERE chat_jid IN (${placeholders}) AND timestamp > ?
        AND is_bot_message = 0 AND content NOT LIKE ?
        AND COALESCE(channel, '') != 'ct-confirm'
        AND content != '' AND content IS NOT NULL
        ${ideaFilter}
      ORDER BY timestamp DESC
      LIMIT ?
    ) ORDER BY timestamp
  `;
  return (idea !== undefined && idea !== ''
    ? db.prepare(sql).all(...jids, sinceTimestamp, `${botPrefix}:%`, idea, limit)
    : db.prepare(sql).all(...jids, sinceTimestamp, `${botPrefix}:%`, limit)) as NewMessage[];
}

/**
 * Get messages for dashboard display — includes bot messages so both sides
 * of the conversation are visible.
 */
export function getMessagesForDashboard(
  _chatJid: string,
  sinceTimestamp: string,
  limit: number = 200,
  idea?: string,
  conversationId: string = 'main',
): NewMessage[] {
  const jids = [OWNER_JID];
  const placeholders = jids.map(() => '?').join(',');
  const ideaFilter = idea !== undefined && idea !== ''
    ? `AND idea = ?`
    : `AND (idea = '' OR idea IS NULL)`;
  const sql = `
    SELECT * FROM (
      SELECT id, chat_jid, sender, sender_name, content, timestamp, is_from_me, is_bot_message, attachment, channel, conversation_id
      FROM messages
      WHERE chat_jid IN (${placeholders}) AND timestamp > ?
        AND content != '' AND content IS NOT NULL
        AND COALESCE(conversation_id, 'main') = ?
        ${ideaFilter}
      ORDER BY timestamp DESC
      LIMIT ?
    ) ORDER BY timestamp
  `;
  const params = idea !== undefined && idea !== ''
    ? [...jids, sinceTimestamp, conversationId, idea, limit]
    : [...jids, sinceTimestamp, conversationId, limit];
  const rows = db.prepare(sql).all(...params) as NewMessage[];
  // Display-only: strip prompt blocks wrapped in <!--hidden--> ... <!--/hidden-->
  // — per-turn context a channel injects into the message text for the
  // orchestrator to read (e.g. a voice app's persona+memory block). Stored
  // content is untouched; every pickup path (getMessagesSince, getNewMessages)
  // still sees the full text.
  const hiddenBlock = /<!--hidden-->[\s\S]*?<!--\/hidden-->/g;
  for (const r of rows) {
    r.content = String(r.content ?? '').replace(hiddenBlock, '').replace(/^\s+/, '');
  }
  return rows;
}

export function createTask(
  task: Omit<ScheduledTask, 'last_run' | 'last_result'>,
): void {
  db.prepare(
    `
    INSERT INTO scheduled_tasks (id, chat_jid, prompt, schedule_type, schedule_value, context_mode, kind, next_run, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    task.id,
    OWNER_JID,
    task.prompt,
    task.schedule_type,
    task.schedule_value,
    task.context_mode || 'isolated',
    task.kind || 'automation',
    task.next_run,
    task.status,
    task.created_at,
  );
}

export function getTaskById(id: string): ScheduledTask | undefined {
  return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as
    | ScheduledTask
    | undefined;
}

export function getAllTasks(): ScheduledTask[] {
  return db
    .prepare('SELECT * FROM scheduled_tasks ORDER BY created_at DESC')
    .all() as ScheduledTask[];
}

export function updateTask(
  id: string,
  updates: Partial<
    Pick<
      ScheduledTask,
      | 'prompt'
      | 'schedule_type'
      | 'schedule_value'
      | 'kind'
      | 'next_run'
      | 'status'
    >
  >,
): void {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.prompt !== undefined) {
    fields.push('prompt = ?');
    values.push(updates.prompt);
  }
  if (updates.schedule_type !== undefined) {
    fields.push('schedule_type = ?');
    values.push(updates.schedule_type);
  }
  if (updates.schedule_value !== undefined) {
    fields.push('schedule_value = ?');
    values.push(updates.schedule_value);
  }
  if (updates.kind !== undefined) {
    fields.push('kind = ?');
    values.push(updates.kind);
  }
  if (updates.next_run !== undefined) {
    fields.push('next_run = ?');
    values.push(updates.next_run);
  }
  if (updates.status !== undefined) {
    fields.push('status = ?');
    values.push(updates.status);
  }

  if (fields.length === 0) return;

  values.push(id);
  db.prepare(
    `UPDATE scheduled_tasks SET ${fields.join(', ')} WHERE id = ?`,
  ).run(...values);
}

export function deleteTask(id: string): void {
  // Delete child records first (FK constraint)
  db.prepare('DELETE FROM task_run_logs WHERE task_id = ?').run(id);
  db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id);
}

export function getDueTasks(): ScheduledTask[] {
  const now = new Date().toISOString();
  return db
    .prepare(
      `
    SELECT * FROM scheduled_tasks
    WHERE status = 'active' AND next_run IS NOT NULL AND next_run <= ?
    ORDER BY next_run
  `,
    )
    .all(now) as ScheduledTask[];
}

export function updateTaskAfterRun(
  id: string,
  nextRun: string | null,
  lastResult: string,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `
    UPDATE scheduled_tasks
    SET next_run = ?, last_run = ?, last_result = ?, status = CASE WHEN ? IS NULL THEN 'completed' ELSE status END
    WHERE id = ?
  `,
  ).run(nextRun, now, lastResult, nextRun, id);
}

export function logTaskRun(log: TaskRunLog): void {
  db.prepare(
    `
    INSERT INTO task_run_logs (task_id, run_at, duration_ms, status, result, error)
    VALUES (?, ?, ?, ?, ?, ?)
  `,
  ).run(
    log.task_id,
    log.run_at,
    log.duration_ms,
    log.status,
    log.result,
    log.error,
  );
}

/** Has this task logged any run (started/success/error/missed) at or after
 *  `since`? The absence inventory uses this so an overdue task that actually
 *  fired is not reported as missed. */
export function hasTaskRunSince(taskId: string, since: string): boolean {
  const row = db.prepare(
    'SELECT COUNT(*) AS n FROM task_run_logs WHERE task_id = ? AND run_at >= ?',
  ).get(taskId, since) as { n: number };
  return (row?.n || 0) > 0;
}

/** Prune old task_run_logs, keeping at most `keep` rows per task. */export function pruneTaskRunLogs(keep = 100): number {
  const result = db.prepare(
    `
    DELETE FROM task_run_logs WHERE id NOT IN (
      SELECT id FROM (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY run_at DESC) AS rn
        FROM task_run_logs
      ) WHERE rn <= ?
    )
  `,
  ).run(keep);
  return result.changes;
}

// --- Sentry (software-security scanner) helpers ------------------------------
// The MODEL is the analyst: it judges the scan output itself (a smart model
// knows what a normal Linux desktop looks like) and flags what's wrong. The
// host only logs the row and relays the flags — no baseline, no host-side
// diff, nothing mechanical to get wrong.

export function logSentryScan(row: {
  ts: string;
  mode: string;
  verdict: string;
  summary?: string;
  rawJson?: string;
  findingsJson?: string;
}): void {
  db.prepare(
    `INSERT INTO sentry_scans (ts, mode, verdict, summary, raw_json, findings_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(row.ts, row.mode, row.verdict, row.summary ?? null, row.rawJson ?? null, row.findingsJson ?? null);
}

export function getRecentSentryScans(limit = 20): Array<{
  id: number; ts: string; mode: string; verdict: string; summary: string | null;
}> {
  return db
    .prepare(
      `SELECT id, ts, mode, verdict, summary FROM sentry_scans ORDER BY ts DESC LIMIT ?`,
    )
    .all(Math.max(1, limit)) as Array<{
    id: number; ts: string; mode: string; verdict: string; summary: string | null;
  }>;
}

// --- V2 query functions ---

function escapeLike(s: string): string {
  return s.replace(/[%_\\]/g, c => '\\' + c);
}

export function searchMessages(
  query: string,
  _chatJid: string,
  limit: number = 50,
): Array<{ id: string; content: string; chat_jid: string; timestamp: string }> {
  return db
    .prepare(
      `SELECT id, content, chat_jid, timestamp FROM messages
       WHERE chat_jid = ? AND content LIKE ? ESCAPE '\\'
       ORDER BY timestamp DESC LIMIT ?`,
    )
    .all(OWNER_JID, `%${escapeLike(query)}%`, limit) as Array<{
    id: string;
    content: string;
    chat_jid: string;
    timestamp: string;
  }>;
}

export function searchTasks(
  query: string,
  limit: number = 50,
): Array<{ id: string; prompt: string; status: string }> {
  return db
    .prepare(
      `SELECT id, prompt, status FROM scheduled_tasks
       WHERE prompt LIKE ? ESCAPE '\\'
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(`%${escapeLike(query)}%`, limit) as Array<{
    id: string;
    prompt: string;
    status: string;
  }>;
}

export function getRecentMessages(
  limit: number = 50,
): Array<{
  id: string;
  chat_jid: string;
  sender_name: string;
  content: string;
  timestamp: string;
}> {
  return db
    .prepare(
      `SELECT id, chat_jid, sender_name, content, timestamp FROM messages
       WHERE content != '' AND content IS NOT NULL
       ORDER BY timestamp DESC LIMIT ?`,
    )
    .all(limit) as Array<{
    id: string;
    chat_jid: string;
    sender_name: string;
    content: string;
    timestamp: string;
  }>;
}

export function getBotMessagesSince(
  _chatJid: string,
  sinceTimestamp: string,
  limit: number = 200,
): Array<{ id: string; content: string; timestamp: string }> {
  return db
    .prepare(
      `SELECT id, content, timestamp FROM messages
       WHERE chat_jid = ? AND is_bot_message = 1 AND timestamp > ?
       ORDER BY timestamp DESC LIMIT ?`,
    )
    .all(OWNER_JID, sinceTimestamp, limit) as Array<{
    id: string;
    content: string;
    timestamp: string;
  }>;
}

// --- Router state accessors ---

export function getRouterState(key: string): string | undefined {
  const row = db
    .prepare('SELECT value FROM router_state WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value;
}

export function setRouterState(key: string, value: string): void {
  db.prepare(
    'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
  ).run(key, value);
}

// --- Security frame-server host (the detector + webcam + display) ---
// "Satellite" in the codebase means the remote mic/speaker (audio, on the Pi);
// this is a DIFFERENT thing — the host running the security frame server on
// port 8765 (the laptop, where the webcam + GPU live). It is NOT discovered
// from the UI's connection (the UI and the frame server are separate); it is
// an explicit setting (router state `security:satellite_ip` / env), defaulting
// to the Warden server itself (127.0.0.1) so capture fails clearly rather than
// hitting a wrong IP when unconfigured. No hardcoded laptop IP.
export function getSatelliteIp(): string {
  return (
    getRouterState('security:satellite_ip') ||
    getRouterState('security:laptop_ip') ||
    process.env.WARDEN_SECURITY_SATELLITE_IP ||
    process.env.WARDEN_SECURITY_LAPTOP_IP ||
    '127.0.0.1'
  ).trim();
}

// --- Session accessors ---

export function getSession(groupFolder: string): string | undefined {
  const row = db
    .prepare('SELECT session_id FROM sessions WHERE group_folder = ?')
    .get(groupFolder) as { session_id: string } | undefined;
  return row?.session_id;
}

export function setSession(groupFolder: string, sessionId: string): void {
  db.prepare(
    'INSERT OR REPLACE INTO sessions (group_folder, session_id) VALUES (?, ?)',
  ).run(groupFolder, sessionId);
}

export function deleteSession(groupFolder: string): boolean {
  const result = db.prepare('DELETE FROM sessions WHERE group_folder = ?').run(groupFolder);
  return result.changes > 0;
}

export function getAllSessions(): Record<string, string> {
  const rows = db
    .prepare('SELECT group_folder, session_id FROM sessions')
    .all() as Array<{ group_folder: string; session_id: string }>;
  const result: Record<string, string> = {};
  for (const row of rows) {
    result[row.group_folder] = row.session_id;
  }
  return result;
}

// --- Automations (formerly user_tasks) ---

// --- User Tasks (now automations) ---

export function getUserTasks(userId: string): any[] {
  return db
    .prepare('SELECT * FROM automations WHERE user_id = ? ORDER BY time')
    .all(userId)
    .map((t: any) => ({
      ...t,
      enabled: !!t.enabled,
    }));
}

export function createUserTask(
  userId: string,
  task: { time: string; action: string },
): any {
  const id = `utask-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  db.prepare(
    'INSERT INTO automations (id, user_id, time, action) VALUES (?, ?, ?, ?)',
  ).run(id, userId, task.time, task.action);
  return {
    id,
    user_id: userId,
    time: task.time,
    action: task.action,
    enabled: true,
    last_run: null,
  };
}

export function updateUserTask(
  taskId: string,
  updates: { time?: string; action?: string; enabled?: boolean },
): any | undefined {
  const existing = db
    .prepare('SELECT * FROM automations WHERE id = ?')
    .get(taskId) as any;
  if (!existing) return undefined;
  const time = updates.time ?? existing.time;
  const action = updates.action ?? existing.action;
  const enabled =
    updates.enabled !== undefined ? (updates.enabled ? 1 : 0) : existing.enabled;
  db.prepare(
    'UPDATE automations SET time = ?, action = ?, enabled = ? WHERE id = ?',
  ).run(time, action, enabled, taskId);
  return { ...existing, time, action, enabled: !!enabled };
}

export function deleteUserTask(taskId: string): boolean {
  return (
    db.prepare('DELETE FROM automations WHERE id = ?').run(taskId).changes > 0
  );
}

export function getDueUserTasks(currentTime: string): any[] {
  return db
    .prepare(
      "SELECT t.* FROM automations t WHERE t.enabled = 1 AND t.time = ? AND (t.last_run IS NULL OR t.last_run < date('now'))",
    )
    .all(currentTime)
    .map((t: any) => ({
      ...t,
      enabled: true,
    }));
}

export function markTaskRun(taskId: string): void {
  db.prepare(
    "UPDATE automations SET last_run = datetime('now') WHERE id = ?",
  ).run(taskId);
}

// --- Work Tasks ---

export interface WorkTask {
  id: string;
  title: string;
  description: string;
  notes: string;
  status: string;
  priority: string;
  assigned_to: string | null;
  created_by: string;
  due_date: string | null;
  project_id: string | null;
  parent_id: string | null;
  test_command: string | null;
  definition_of_done: string;
  completion_evidence: string;
  position: number;
  depends_on: string;
  tools: string;
  scope?: string;
  requirement_ids?: string;
  harness?: string;
  summary: string;
  attempts: number;
  deferred: number;
  created_at: string;
  updated_at: string;
  confirmed: number;
}

export function getWorkTasks(userId?: string): WorkTask[] {
  if (userId) {
    return db
      .prepare('SELECT * FROM user_work_tasks WHERE assigned_to = ? ORDER BY created_at DESC')
      .all(userId) as WorkTask[];
  }
  return db
    .prepare('SELECT * FROM user_work_tasks ORDER BY created_at DESC')
    .all() as WorkTask[];
}

export function getWorkTask(taskId: string): WorkTask | undefined {
  return db
    .prepare('SELECT * FROM user_work_tasks WHERE id = ?')
    .get(taskId) as WorkTask | undefined;
}

export function createWorkTask(task: {
  title: string;
  description?: string;
  notes?: string;
  priority?: string;
  assigned_to?: string;
  created_by: string;
  due_date?: string;
  project_id?: string;
  parent_id?: string | null;
  test_command?: string | null;
  definition_of_done?: string | unknown[] | null;
  depends_on?: string[] | string | null;
  position?: number;
  tools?: string[] | string | null;
  scope?: string | Record<string, unknown> | null;
  summary?: string;
  confirmed?: number;
}): WorkTask {
  const id = `wtask-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const now = new Date().toISOString();
  const projectId = task.project_id || null;
  const parentId = task.parent_id || null;
  let position: number;
  if (typeof task.position === 'number' && Number.isFinite(task.position)) {
    position = Math.trunc(task.position);
  } else {
    const row = parentId
      ? db.prepare("SELECT COALESCE(MAX(position), -1) AS m FROM user_work_tasks WHERE COALESCE(project_id, '') = COALESCE(?, '') AND parent_id = ?").get(projectId, parentId) as { m: number } | undefined
      : db.prepare("SELECT COALESCE(MAX(position), -1) AS m FROM user_work_tasks WHERE COALESCE(project_id, '') = COALESCE(?, '') AND (parent_id IS NULL OR parent_id = '')").get(projectId) as { m: number } | undefined;
    position = (row?.m ?? -1) + 1;
  }
  const toolsJson = Array.isArray(task.tools)
    ? JSON.stringify(task.tools.map(String))
    : (typeof task.tools === 'string' && task.tools.trim() ? task.tools : '[]');
  const dodJson = normalizeDefinitionOfDoneForStorage(task.definition_of_done);
  const dependsJson = Array.isArray(task.depends_on)
    ? JSON.stringify(task.depends_on.map(String))
    : (typeof task.depends_on === 'string' && task.depends_on.trim() ? task.depends_on : '[]');
  const scopeJson = task.scope == null ? '' : (typeof task.scope === 'string' ? task.scope : JSON.stringify(task.scope));
  db.prepare(
    'INSERT INTO user_work_tasks (id, title, description, notes, priority, assigned_to, created_by, due_date, project_id, parent_id, test_command, definition_of_done, completion_evidence, position, tools, scope, summary, depends_on, created_at, updated_at, confirmed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, task.title, task.description || '', task.notes || '', task.priority || 'medium', task.assigned_to || null, task.created_by, task.due_date || null, projectId, parentId, task.test_command || null, dodJson, '', position, toolsJson, scopeJson, task.summary || '', dependsJson, now, now, task.confirmed ?? 1);
  if (projectId) recalcProjectProgress(projectId);
  return getWorkTask(id)!;
}

export function updateWorkTask(taskId: string, updates: Partial<Omit<WorkTask, 'tools'>> & { tools?: string[] | string }): WorkTask | undefined {
  const existing = getWorkTask(taskId);
  if (!existing) return undefined;
  const fields: string[] = [];
  const values: any[] = [];
  if (updates.title !== undefined) { fields.push('title = ?'); values.push(updates.title); }
  if (updates.description !== undefined) { fields.push('description = ?'); values.push(updates.description); }
  if (updates.notes !== undefined) { fields.push('notes = ?'); values.push(updates.notes); }
  if (updates.status !== undefined) { fields.push('status = ?'); values.push(updates.status); }
  if (updates.priority !== undefined) { fields.push('priority = ?'); values.push(updates.priority); }
  if (updates.assigned_to !== undefined) { fields.push('assigned_to = ?'); values.push(updates.assigned_to); }
  if (updates.due_date !== undefined) { fields.push('due_date = ?'); values.push(updates.due_date); }
  if (updates.project_id !== undefined) { fields.push('project_id = ?'); values.push(updates.project_id); }
  if (updates.parent_id !== undefined) { fields.push('parent_id = ?'); values.push(updates.parent_id || null); }
  if (updates.test_command !== undefined) { fields.push('test_command = ?'); values.push(updates.test_command || null); }
  if (updates.definition_of_done !== undefined) {
    fields.push('definition_of_done = ?'); values.push(normalizeDefinitionOfDoneForStorage(updates.definition_of_done));
  }
  if (updates.completion_evidence !== undefined) {
    fields.push('completion_evidence = ?'); values.push(String(updates.completion_evidence || ''));
  }
  if (updates.position !== undefined) { fields.push('position = ?'); values.push(Math.trunc(Number(updates.position) || 0)); }
  if (updates.tools !== undefined) {
    const toolsJson = Array.isArray(updates.tools)
      ? JSON.stringify(updates.tools.map(String))
      : (typeof updates.tools === 'string' && updates.tools.trim() ? updates.tools : '[]');
    fields.push('tools = ?'); values.push(toolsJson);
  }
  if ((updates as any).scope !== undefined) {
    const sv = (updates as any).scope;
    fields.push('scope = ?'); values.push(sv == null ? '' : (typeof sv === 'string' ? sv : JSON.stringify(sv)));
  }
  if ((updates as any).requirement_ids !== undefined) {
    const rv = (updates as any).requirement_ids;
    fields.push('requirement_ids = ?');
    values.push(Array.isArray(rv) ? JSON.stringify(rv.map(String)) : (typeof rv === 'string' && rv.trim() ? rv : '[]'));
  }
  if ((updates as any).harness !== undefined) {
    const hv = (updates as any).harness;
    fields.push('harness = ?');
    values.push(hv == null ? '' : (typeof hv === 'string' ? hv : JSON.stringify(hv)));
  }
  if (updates.summary !== undefined) { fields.push('summary = ?'); values.push(String(updates.summary || '')); }
  if ((updates as any).depends_on !== undefined) {
    const dv = (updates as any).depends_on;
    fields.push('depends_on = ?');
    values.push(Array.isArray(dv) ? JSON.stringify(dv.map(String)) : (typeof dv === 'string' && dv.trim() ? dv : '[]'));
  }
  if (updates.attempts !== undefined) { fields.push('attempts = ?'); values.push(updates.attempts || 0); }
  if (updates.deferred !== undefined) { fields.push('deferred = ?'); values.push(updates.deferred ? 1 : 0); }
  if (updates.confirmed !== undefined) { fields.push('confirmed = ?'); values.push(updates.confirmed ? 1 : 0); }
  if (fields.length === 0) return existing;
  fields.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(taskId);
  db.prepare(`UPDATE user_work_tasks SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  const updated = getWorkTask(taskId);
  if (updates.status !== undefined && updated && updated.project_id) {
    recalcProjectProgress(updated.project_id);
  }
  return updated;
}

export function deleteWorkTask(taskId: string): boolean {
  const existing = getWorkTask(taskId);
  // A deleted parent must not leave children pointing at a dead id.
  try { db.prepare('UPDATE user_work_tasks SET parent_id = NULL WHERE parent_id = ?').run(taskId); } catch { /* best effort */ }
  const ok = (db.prepare('DELETE FROM user_work_tasks WHERE id = ?').run(taskId).changes as number) > 0;
  if (ok && existing && existing.project_id) {
    recalcProjectProgress(existing.project_id);
  }
  return ok;
}

// --- Dashboard Users ---

export function getUsers(): any[] {
  return db
    .prepare('SELECT * FROM dashboard_users ORDER BY created_at')
    .all()
    .map((u: any) => {
      const { password_hash, ...rest } = u;
      return {
        ...rest,
        allowed_sessions: JSON.parse(u.allowed_sessions || '[]'),
        chat_notifications: !!u.chat_notifications,
        has_password: !!password_hash,
        is_admin: !!u.is_admin,
        webdev_locked: !!u.webdev_locked,
      };
    });
}

// --- Projects ---

export interface Project {
  id: string;
  name: string;
  description: string;
  status: string;
  progress: number;
  due_date: string | null;
  project_code: string;
  group_jid: string;
  owner: string;
  shared_with: string;
  archived: number;
  archived_at: string | null;
  completed_at: string | null;
  loop_prompt: string;
  loop_enabled: number;
  loop_interval: number;
  loop_model: string;
  loop_armed_at: string | null;
  active: number;
  plan_contract: string;
  created_at: string;
  updated_at: string;
}

/**
 * The permanent catch-all project. The system requires every work task to
 * belong to a project, so tasks that don't fit a specific project — assorted
 * to-dos, email-driven items — land here instead of forcing the model to
 * invent a project. Seeded at startup with a STABLE id so it can be referenced
 * without a lookup, and guarded so it can never be deleted, archived, or
 * completed: it's always present as the default home.
 */
export const PERSONAL_PROJECT_ID = 'personal';

export interface ProjectFinancials {
  project_id: string;
  budget: number;
  spent: number;
  revenue: number;
  notes: string;
}

export interface ProjectDeliverable {
  id: string;
  project_id: string;
  name: string;
  due_date: string | null;
  done: number;
}

export interface ProjectBlocker {
  id: string;
  project_id: string;
  blocker: string;
  severity: string;
}

export interface ProjectPriority {
  id: string;
  project_id: string;
  item: string;
  impact: string;
  rank: number;
}

export interface TimesheetEntry {
  id: string;
  project_id: string;
  user_id: string;
  date: string;
  hours: number;
  description: string;
  created_at: string;
}

function genId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

export function getProjectsByGroup(groupJid: string): Project[] {
  return db.prepare(
    `SELECT * FROM projects WHERE group_jid = ? AND archived = 0 ORDER BY created_at DESC`
  ).all(groupJid) as Project[];
}

export function getProjectsForUser(_userId: string): Project[] {
  // Single-user Warden: no per-user session scoping. Return all projects.
  return getAllProjects();
}

export function getAllProjects(): Project[] {
  return db.prepare(
    `SELECT * FROM projects WHERE archived = 0 ORDER BY created_at DESC`
  ).all() as Project[];
}

export function getArchivedProjectsForUser(_userId: string): Project[] {
  // Single-user Warden: no per-user session scoping. Return all archived.
  return db.prepare(
    `SELECT * FROM projects WHERE archived = 1 ORDER BY archived_at DESC`
  ).all() as Project[];
}

export function getArchivedProjectsByGroup(groupJid: string): Project[] {
  return db.prepare(
    `SELECT * FROM projects WHERE group_jid = ? AND archived = 1 ORDER BY archived_at DESC`
  ).all(groupJid) as Project[];
}

export function getProject(projectId: string): Project | undefined {
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as Project | undefined;
}

/**
 * Ensure the Personal catch-all project exists with the stable id
 * PERSONAL_PROJECT_ID. Idempotent: if it's already there (even archived or
 * renamed), restore it to active + the right label. Called once at startup.
 */
export function seedPersonalProject(groupJid: string): Project {
  const now = new Date().toISOString();
  const existing = getProject(PERSONAL_PROJECT_ID);
  if (existing) {
    if (existing.archived || existing.name !== 'Personal' || existing.status === 'Completed') {
      db.prepare(
        `UPDATE projects SET archived = 0, archived_at = NULL, completed_at = NULL,
         name = 'Personal', status = 'On Track', progress = 0, updated_at = ? WHERE id = ?`
      ).run(now, PERSONAL_PROJECT_ID);
    }
    return getProject(PERSONAL_PROJECT_ID)!;
  }
  db.prepare(
    `INSERT INTO projects (id, name, description, status, progress, due_date, project_code, group_jid, owner, shared_with, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, NULL, ?, ?, '', '[]', ?, ?)`
  ).run(
    PERSONAL_PROJECT_ID,
    'Personal',
    'Catch-all for assorted tasks that don\'t belong to a specific project.',
    'On Track',
    'personal',
    groupJid,
    now,
    now,
  );
  db.prepare('INSERT INTO project_financials (project_id) VALUES (?)').run(PERSONAL_PROJECT_ID);
  return getProject(PERSONAL_PROJECT_ID)!;
}

/** Resolve a project ID — accepts either the real ID or a project_code. */
export function resolveProjectId(idOrCode: string): string | undefined {
  const direct = db.prepare('SELECT id FROM projects WHERE id = ?').get(idOrCode) as { id: string } | undefined;
  if (direct) return direct.id;
  const byCode = db.prepare('SELECT id FROM projects WHERE project_code = ? COLLATE NOCASE').get(idOrCode) as { id: string } | undefined;
  if (byCode?.id) return byCode.id;
  const byName = db.prepare('SELECT id FROM projects WHERE name = ? COLLATE NOCASE').get(idOrCode) as { id: string } | undefined;
  return byName?.id;
}

/** The active plan (the one "loaded" into the loop). At most one row active. */
export function getActivePlan(): Project | undefined {
  return db.prepare('SELECT * FROM projects WHERE active = 1 AND archived = 0 LIMIT 1').get() as Project | undefined;
}

/** Switch the active plan: every other plan is deactivated. */
export function setActivePlan(projectId: string): Project | undefined {
  const project = getProject(projectId);
  if (!project) return undefined;
  try {
    db.exec('BEGIN');
    db.prepare('UPDATE projects SET active = 0 WHERE active = 1').run();
    db.prepare('UPDATE projects SET active = 1, updated_at = ? WHERE id = ?').run(new Date().toISOString(), projectId);
    db.exec('COMMIT');
  } catch {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
  }
  return getProject(projectId);
}

export function createProject(data: { name: string; group_jid: string; description?: string; status?: string; due_date?: string; project_code?: string }): Project {
  const id = genId();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO projects (id, name, description, status, progress, due_date, project_code, group_jid, owner, shared_with, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, '', '[]', ?, ?)`
  ).run(id, data.name, data.description || '', data.status || 'On Track', data.due_date || null, data.project_code || '', data.group_jid, now, now);
  db.prepare('INSERT INTO project_financials (project_id) VALUES (?)').run(id);
  return getProject(id)!;
}

export function updateProject(projectId: string, updates: Partial<Pick<Project, 'name' | 'description' | 'status' | 'progress' | 'due_date' | 'project_code' | 'group_jid' | 'loop_prompt' | 'loop_enabled' | 'loop_interval' | 'loop_model' | 'loop_armed_at' | 'active' | 'plan_contract'>>): Project | undefined {
  const existing = getProject(projectId);
  if (!existing) return undefined;
  const fields: string[] = [];
  const values: any[] = [];
  for (const [key, val] of Object.entries(updates)) {
    if (val !== undefined && ['name', 'description', 'status', 'progress', 'due_date', 'project_code', 'group_jid', 'loop_prompt', 'loop_enabled', 'loop_interval', 'loop_model', 'loop_armed_at', 'active', 'plan_contract'].includes(key)) {
      fields.push(`${key} = ?`);
      values.push(val);
    }
  }
  if (fields.length === 0) return existing;
  fields.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(projectId);
  db.prepare(`UPDATE projects SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getProject(projectId);
}

export function archiveProject(projectId: string): boolean {
  if (projectId === PERSONAL_PROJECT_ID) return false; // permanent project
  const now = new Date().toISOString();
  return db.prepare('UPDATE projects SET archived = 1, archived_at = ?, updated_at = ? WHERE id = ?').run(now, now, projectId).changes > 0;
}

export function restoreProject(projectId: string): boolean {
  const now = new Date().toISOString();
  return db.prepare('UPDATE projects SET archived = 0, archived_at = NULL, updated_at = ? WHERE id = ?').run(now, projectId).changes > 0;
}

export function completeProject(projectId: string): boolean {
  if (projectId === PERSONAL_PROJECT_ID) return false; // permanent project
  const now = new Date().toISOString();
  return db.prepare("UPDATE projects SET status = 'Completed', progress = 100, completed_at = ?, archived = 1, archived_at = ?, updated_at = ? WHERE id = ?").run(now, now, now, projectId).changes > 0;
}

export function deleteProject(projectId: string): boolean {
  if (projectId === PERSONAL_PROJECT_ID) return false; // permanent project
  return db.prepare('DELETE FROM projects WHERE id = ?').run(projectId).changes > 0;
}

// Recalculate progress from deliverables
export function recalcProjectProgress(projectId: string): void {
  // Plan progress is driven by its task tree (steps) when it has any; fall
  // back to deliverables for legacy projects.
  const tasks = db.prepare("SELECT status FROM user_work_tasks WHERE project_id = ?").all(projectId) as Array<{ status: string }>;
  const relevant = tasks.filter((t) => t.status !== 'cancelled');
  if (relevant.length > 0) {
    // review = worker finished, parked for owner — count it as progress too,
    // otherwise task-loop plans without test_command show a frozen bar.
    const done = relevant.filter((t) => t.status === 'completed' || t.status === 'review').length;
    const progress = Math.round(done / relevant.length * 100);
    db.prepare('UPDATE projects SET progress = ?, updated_at = ? WHERE id = ?').run(progress, new Date().toISOString(), projectId);
    return;
  }
  const deliverables = getProjectDeliverables(projectId);
  if (deliverables.length === 0) return;
  const delPoints = deliverables.filter(d => d.done).length;
  const progress = Math.round(delPoints / deliverables.length * 100);
  db.prepare('UPDATE projects SET progress = ?, updated_at = ? WHERE id = ?').run(progress, new Date().toISOString(), projectId);
}

// --- Project Financials ---

export function getProjectFinancials(projectId: string): ProjectFinancials {
  const row = db.prepare('SELECT * FROM project_financials WHERE project_id = ?').get(projectId) as ProjectFinancials | undefined;
  return row || { project_id: projectId, budget: 0, spent: 0, revenue: 0, notes: '' };
}

export function updateProjectFinancials(projectId: string, data: Partial<Omit<ProjectFinancials, 'project_id'>>): ProjectFinancials {
  const existing = getProjectFinancials(projectId);
  db.prepare(
    `INSERT INTO project_financials (project_id, budget, spent, revenue, notes) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET budget=excluded.budget, spent=excluded.spent, revenue=excluded.revenue, notes=excluded.notes`
  ).run(
    projectId,
    data.budget ?? existing.budget,
    data.spent ?? existing.spent,
    data.revenue ?? existing.revenue,
    data.notes ?? existing.notes,
  );
  return getProjectFinancials(projectId);
}

// --- Project Deliverables ---

export function getProjectDeliverables(projectId: string): ProjectDeliverable[] {
  return db.prepare('SELECT * FROM project_deliverables WHERE project_id = ? ORDER BY done ASC, due_date ASC').all(projectId) as ProjectDeliverable[];
}

export function addProjectDeliverable(projectId: string, name: string, dueDate?: string): ProjectDeliverable {
  const id = genId();
  db.prepare('INSERT INTO project_deliverables (id, project_id, name, due_date) VALUES (?, ?, ?, ?)').run(id, projectId, name, dueDate || null);
  recalcProjectProgress(projectId);
  return db.prepare('SELECT * FROM project_deliverables WHERE id = ?').get(id) as ProjectDeliverable;
}

export function toggleDeliverable(deliverableId: string): ProjectDeliverable | undefined {
  const d = db.prepare('SELECT * FROM project_deliverables WHERE id = ?').get(deliverableId) as ProjectDeliverable | undefined;
  if (!d) return undefined;
  db.prepare('UPDATE project_deliverables SET done = ? WHERE id = ?').run(d.done ? 0 : 1, deliverableId);
  recalcProjectProgress(d.project_id);
  return db.prepare('SELECT * FROM project_deliverables WHERE id = ?').get(deliverableId) as ProjectDeliverable;
}

/** Set a deliverable's done state to an explicit value (used by the Kontact
 *  VTODO mirror-back so a checkbox toggle in KOrganizer flows into the project
 *  graph, not just a flip-from-current). */
export function setDeliverableDone(deliverableId: string, done: 0 | 1): boolean {
  const d = db.prepare('SELECT project_id FROM project_deliverables WHERE id = ?').get(deliverableId) as { project_id: string } | undefined;
  if (!d) return false;
  const changes = db.prepare('UPDATE project_deliverables SET done = ? WHERE id = ? AND done != ?').run(done, deliverableId, done).changes;
  if (changes > 0) recalcProjectProgress(d.project_id);
  return changes > 0;
}

export function updateDeliverable(deliverableId: string, name?: string, dueDate?: string | null): ProjectDeliverable | undefined {
  const d = db.prepare('SELECT * FROM project_deliverables WHERE id = ?').get(deliverableId) as ProjectDeliverable | undefined;
  if (!d) return undefined;
  const newName = name !== undefined ? name : d.name;
  const newDue = dueDate !== undefined ? dueDate : d.due_date;
  db.prepare('UPDATE project_deliverables SET name = ?, due_date = ? WHERE id = ?').run(newName, newDue, deliverableId);
  return db.prepare('SELECT * FROM project_deliverables WHERE id = ?').get(deliverableId) as ProjectDeliverable;
}

export function deleteDeliverable(deliverableId: string): boolean {
  const d = db.prepare('SELECT project_id FROM project_deliverables WHERE id = ?').get(deliverableId) as { project_id: string } | undefined;
  const ok = db.prepare('DELETE FROM project_deliverables WHERE id = ?').run(deliverableId).changes > 0;
  if (ok && d) recalcProjectProgress(d.project_id);
  return ok;
}

// --- Project Blockers ---

export function getProjectBlockers(projectId: string): ProjectBlocker[] {
  return db.prepare('SELECT * FROM project_blockers WHERE project_id = ?').all(projectId) as ProjectBlocker[];
}

export function addProjectBlocker(projectId: string, blocker: string, severity?: string): ProjectBlocker {
  const id = genId();
  db.prepare('INSERT INTO project_blockers (id, project_id, blocker, severity) VALUES (?, ?, ?, ?)').run(id, projectId, blocker, severity || 'medium');
  return db.prepare('SELECT * FROM project_blockers WHERE id = ?').get(id) as ProjectBlocker;
}

export function deleteBlocker(blockerId: string): boolean {
  return db.prepare('DELETE FROM project_blockers WHERE id = ?').run(blockerId).changes > 0;
}

// --- Project Priorities ---

export function getProjectPriorities(projectId: string): ProjectPriority[] {
  return db.prepare('SELECT * FROM project_priorities WHERE project_id = ? ORDER BY rank ASC').all(projectId) as ProjectPriority[];
}

export function addProjectPriority(projectId: string, item: string, impact?: string): ProjectPriority {
  const id = genId();
  const maxRank = (db.prepare('SELECT MAX(rank) as mr FROM project_priorities WHERE project_id = ?').get(projectId) as any)?.mr || 0;
  db.prepare('INSERT INTO project_priorities (id, project_id, item, impact, rank) VALUES (?, ?, ?, ?, ?)').run(id, projectId, item, impact || 'medium', maxRank + 1);
  return db.prepare('SELECT * FROM project_priorities WHERE id = ?').get(id) as ProjectPriority;
}

export function deleteProjectPriority(priorityId: string): boolean {
  return db.prepare('DELETE FROM project_priorities WHERE id = ?').run(priorityId).changes > 0;
}

// --- Timesheet ---

export function getTimesheetEntries(projectId: string): (TimesheetEntry & { user_name?: string })[] {
  return db.prepare(
    `SELECT t.*, u.name AS user_name FROM project_timesheet t
     LEFT JOIN dashboard_users u ON t.user_id = u.id
     WHERE t.project_id = ? ORDER BY t.date DESC, t.created_at DESC`
  ).all(projectId) as (TimesheetEntry & { user_name?: string })[];
}

export function addTimesheetEntry(data: { project_id: string; user_id: string; date: string; hours: number; description?: string }): TimesheetEntry {
  const id = genId();
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO project_timesheet (id, project_id, user_id, date, hours, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(id, data.project_id, data.user_id, data.date, data.hours, data.description || '', now);
  return db.prepare('SELECT * FROM project_timesheet WHERE id = ?').get(id) as TimesheetEntry;
}

export function deleteTimesheetEntry(entryId: string): boolean {
  return db.prepare('DELETE FROM project_timesheet WHERE id = ?').run(entryId).changes > 0;
}

export function getTimesheetSummary(projectId: string): { total_hours: number; by_user: { user_id: string; user_name: string; hours: number }[] } {
  const total = (db.prepare('SELECT COALESCE(SUM(hours), 0) as total FROM project_timesheet WHERE project_id = ?').get(projectId) as any).total;
  const byUser = db.prepare(
    `SELECT t.user_id, u.name AS user_name, SUM(t.hours) AS hours
     FROM project_timesheet t LEFT JOIN dashboard_users u ON t.user_id = u.id
     WHERE t.project_id = ? GROUP BY t.user_id ORDER BY hours DESC`
  ).all(projectId) as { user_id: string; user_name: string; hours: number }[];
  return { total_hours: total, by_user: byUser };
}

// --- Active Timers ---

export interface ActiveTimer {
  id: string;
  project_id: string;
  user_id: string;
  description: string;
  started_at: string;
  project_name?: string;
  user_name?: string;
}

export function getActiveTimers(projectId?: string): ActiveTimer[] {
  if (projectId) {
    return db.prepare(
      `SELECT t.*, p.name AS project_name, u.name AS user_name FROM active_timers t
       LEFT JOIN projects p ON t.project_id = p.id
       LEFT JOIN dashboard_users u ON t.user_id = u.id
       WHERE t.project_id = ? ORDER BY t.started_at DESC`
    ).all(projectId) as ActiveTimer[];
  }
  return db.prepare(
    `SELECT t.*, p.name AS project_name, u.name AS user_name FROM active_timers t
     LEFT JOIN projects p ON t.project_id = p.id
     LEFT JOIN dashboard_users u ON t.user_id = u.id
     ORDER BY t.started_at DESC`
  ).all() as ActiveTimer[];
}

export function startTimer(data: { project_id: string; user_id: string; description?: string }): ActiveTimer {
  const id = genId();
  const now = new Date().toISOString();
  db.prepare('INSERT INTO active_timers (id, project_id, user_id, description, started_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, data.project_id, data.user_id, data.description || '', now);
  return db.prepare(
    `SELECT t.*, p.name AS project_name, u.name AS user_name FROM active_timers t
     LEFT JOIN projects p ON t.project_id = p.id LEFT JOIN dashboard_users u ON t.user_id = u.id
     WHERE t.id = ?`
  ).get(id) as ActiveTimer;
}

export function stopTimer(timerId: string): TimesheetEntry | null {
  const timer = db.prepare('SELECT * FROM active_timers WHERE id = ?').get(timerId) as ActiveTimer | undefined;
  if (!timer) return null;
  const started = new Date(timer.started_at);
  const elapsed = (Date.now() - started.getTime()) / 3600000; // hours
  const hours = Math.round(elapsed * 4) / 4; // round to nearest 15 min
  const date = new Date().toISOString().split('T')[0];
  const entry = addTimesheetEntry({
    project_id: timer.project_id,
    user_id: timer.user_id,
    date,
    hours: Math.max(hours, 0.25), // minimum 15 min
    description: timer.description,
  });
  db.prepare('DELETE FROM active_timers WHERE id = ?').run(timerId);
  return entry;
}

export function deleteTimer(timerId: string): boolean {
  return db.prepare('DELETE FROM active_timers WHERE id = ?').run(timerId).changes > 0;
}

export function updateTimesheetEntry(entryId: string, updates: { date?: string; hours?: number; description?: string }): TimesheetEntry | undefined {
  const existing = db.prepare('SELECT * FROM project_timesheet WHERE id = ?').get(entryId) as TimesheetEntry | undefined;
  if (!existing) return undefined;
  const fields: string[] = [];
  const values: any[] = [];
  if (updates.date !== undefined) { fields.push('date = ?'); values.push(updates.date); }
  if (updates.hours !== undefined) { fields.push('hours = ?'); values.push(updates.hours); }
  if (updates.description !== undefined) { fields.push('description = ?'); values.push(updates.description); }
  if (fields.length === 0) return existing;
  values.push(entryId);
  db.prepare(`UPDATE project_timesheet SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return db.prepare('SELECT * FROM project_timesheet WHERE id = ?').get(entryId) as TimesheetEntry;
}

// --- Email Accounts ---

export interface EmailAccount {
  id: string;
  user_id: string | null;
  name: string;
  email: string;
  imap_host: string;
  imap_port: number;
  smtp_host: string;
  smtp_port: number;
  username: string;
  password: string;
  use_tls: number;
  read_only: number;
  enabled: number;
  created_at: string;
  oauth_account_id?: string | null;
  outbound_allowlist?: string | null;
  outbound_max_recipients?: number;
  outbound_guard?: number;
}

export function createEmailAccount(account: {
  name: string;
  email: string;
  imap_host: string;
  imap_port?: number;
  smtp_host: string;
  smtp_port?: number;
  username: string;
  password: string;
  use_tls?: boolean;
  read_only?: boolean;
  enabled?: boolean;
  user_id?: string | null;
  outbound_guard?: boolean;
  outbound_allowlist?: string | null;
  outbound_max_recipients?: number;
}): EmailAccount {
  const id = `email-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO email_accounts (id, user_id, name, email, imap_host, imap_port, smtp_host, smtp_port, username, password, use_tls, read_only, enabled, outbound_guard, outbound_allowlist, outbound_max_recipients, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    account.user_id ?? null,
    account.name,
    account.email,
    account.imap_host,
    account.imap_port ?? 993,
    account.smtp_host,
    account.smtp_port ?? 587,
    account.username,
    account.password,
    account.use_tls === false ? 0 : 1,
    account.read_only === false ? 0 : 1, // DEFAULT READ ONLY
    account.enabled === false ? 0 : 1,
    account.outbound_guard ? 1 : 0,
    account.outbound_allowlist ?? null,
    account.outbound_max_recipients ?? 0,
    now,
  );
  return getEmailAccount(id)!;
}

export function getEmailAccounts(_userId?: string | null): EmailAccount[] {
  // Single-user: every account belongs to the owner. The old multi-user
  // scoping (NULL-owned "system" accounts vs per-user rows) silently hid
  // accounts saved with user_id='owner' from unscoped calls — the dashboard
  // and iris both saw an empty list. Scoping dropped; return everything.
  return db
    .prepare('SELECT * FROM email_accounts ORDER BY created_at DESC')
    .all() as EmailAccount[];
}

export function getEmailAccount(id: string): EmailAccount | undefined {
  return db
    .prepare('SELECT * FROM email_accounts WHERE id = ?')
    .get(id) as EmailAccount | undefined;
}

export function updateEmailAccount(
  id: string,
  updates: Partial<Omit<EmailAccount, 'id' | 'created_at'>>,
): EmailAccount | undefined {
  const existing = getEmailAccount(id);
  if (!existing) return undefined;

  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.name !== undefined) { fields.push('name = ?'); values.push(updates.name); }
  if (updates.email !== undefined) { fields.push('email = ?'); values.push(updates.email); }
  if (updates.imap_host !== undefined) { fields.push('imap_host = ?'); values.push(updates.imap_host); }
  if (updates.imap_port !== undefined) { fields.push('imap_port = ?'); values.push(updates.imap_port); }
  if (updates.smtp_host !== undefined) { fields.push('smtp_host = ?'); values.push(updates.smtp_host); }
  if (updates.smtp_port !== undefined) { fields.push('smtp_port = ?'); values.push(updates.smtp_port); }
  if (updates.username !== undefined) { fields.push('username = ?'); values.push(updates.username); }
  if (updates.password !== undefined) { fields.push('password = ?'); values.push(updates.password); }
  if (updates.use_tls !== undefined) { fields.push('use_tls = ?'); values.push(updates.use_tls); }
  if (updates.read_only !== undefined) { fields.push('read_only = ?'); values.push(updates.read_only); }
  if (updates.enabled !== undefined) { fields.push('enabled = ?'); values.push(updates.enabled); }
  if (updates.user_id !== undefined) { fields.push('user_id = ?'); values.push(updates.user_id); }
  if (updates.oauth_account_id !== undefined) { fields.push('oauth_account_id = ?'); values.push(updates.oauth_account_id); }
  if (updates.outbound_guard !== undefined) { fields.push('outbound_guard = ?'); values.push(updates.outbound_guard); }
  if (updates.outbound_allowlist !== undefined) { fields.push('outbound_allowlist = ?'); values.push(updates.outbound_allowlist); }
  if (updates.outbound_max_recipients !== undefined) { fields.push('outbound_max_recipients = ?'); values.push(updates.outbound_max_recipients); }

  if (fields.length === 0) return existing;

  values.push(id);
  db.prepare(`UPDATE email_accounts SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getEmailAccount(id);
}

export function deleteEmailAccount(id: string): boolean {
  return db.prepare('DELETE FROM email_accounts WHERE id = ?').run(id).changes > 0;
}

// --- Email Drafts ---

export interface EmailDraft {
  id: string;
  account_id: string;
  to_email: string;
  subject: string;
  body: string;
  created_at: string;
}

export function createEmailDraft(draft: {
  account_id: string;
  to_email: string;
  subject: string;
  body: string;
}): EmailDraft {
  const id = `draft-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO email_drafts (id, account_id, to_email, subject, body, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, draft.account_id, draft.to_email, draft.subject, draft.body, now);
  return getEmailDraft(id)!;
}

export function getEmailDraft(id: string): EmailDraft | undefined {
  return db.prepare('SELECT * FROM email_drafts WHERE id = ?').get(id) as EmailDraft | undefined;
}

export function getEmailDraftsByAccount(accountId: string): EmailDraft[] {
  return db
    .prepare('SELECT * FROM email_drafts WHERE account_id = ? ORDER BY created_at DESC')
    .all(accountId) as EmailDraft[];
}

export function deleteEmailDraft(id: string): boolean {
  return db.prepare('DELETE FROM email_drafts WHERE id = ?').run(id).changes > 0;
}

// --- OAuth accounts ---

export interface OAuthAccount {
  id: string;
  user_id: string;
  provider: string;
  scopes: string;
  access_token: string;
  refresh_token: string;
  token_iv: string;
  token_auth_tag: string;
  refresh_iv: string;
  refresh_auth_tag: string;
  expires_at: string;
  email: string | null;
  calendar_enabled: number;
  email_enabled: number;
  enabled: number;
  last_calendar_sync: string | null;
  hidden_calendars: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export function createOAuthAccount(data: {
  id: string;
  user_id: string;
  provider: string;
  scopes: string;
  access_token: string;
  refresh_token: string;
  token_iv: string;
  token_auth_tag: string;
  refresh_iv: string;
  refresh_auth_tag: string;
  expires_at: string;
  email?: string | null;
  calendar_enabled?: number;
  email_enabled?: number;
  enabled?: number;
}): OAuthAccount {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO oauth_accounts (id, user_id, provider, scopes, access_token, refresh_token, token_iv, token_auth_tag, refresh_iv, refresh_auth_tag, expires_at, email, calendar_enabled, email_enabled, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    data.id,
    data.user_id,
    data.provider,
    data.scopes,
    data.access_token,
    data.refresh_token,
    data.token_iv,
    data.token_auth_tag,
    data.refresh_iv,
    data.refresh_auth_tag,
    data.expires_at,
    data.email ?? null,
    data.calendar_enabled ?? 1,
    data.email_enabled ?? 1,
    data.enabled ?? 1,
    now,
    now,
  );
  return getOAuthAccount(data.id)!;
}

export function getOAuthAccount(id: string): OAuthAccount | undefined {
  return db
    .prepare('SELECT * FROM oauth_accounts WHERE id = ?')
    .get(id) as OAuthAccount | undefined;
}

export function getOAuthAccountsByUser(userId: string): OAuthAccount[] {
  return db
    .prepare('SELECT * FROM oauth_accounts WHERE user_id = ? ORDER BY created_at DESC')
    .all(userId) as OAuthAccount[];
}

export function getOAuthAccountsWithCalendar(): OAuthAccount[] {
  return db
    .prepare('SELECT * FROM oauth_accounts WHERE calendar_enabled = 1 AND enabled = 1')
    .all() as OAuthAccount[];
}

export function updateOAuthAccount(
  id: string,
  updates: Partial<Omit<OAuthAccount, 'id' | 'created_at'>>,
): OAuthAccount | undefined {
  const existing = getOAuthAccount(id);
  if (!existing) return undefined;

  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.user_id !== undefined) { fields.push('user_id = ?'); values.push(updates.user_id); }
  if (updates.provider !== undefined) { fields.push('provider = ?'); values.push(updates.provider); }
  if (updates.scopes !== undefined) { fields.push('scopes = ?'); values.push(updates.scopes); }
  if (updates.access_token !== undefined) { fields.push('access_token = ?'); values.push(updates.access_token); }
  if (updates.refresh_token !== undefined) { fields.push('refresh_token = ?'); values.push(updates.refresh_token); }
  if (updates.token_iv !== undefined) { fields.push('token_iv = ?'); values.push(updates.token_iv); }
  if (updates.token_auth_tag !== undefined) { fields.push('token_auth_tag = ?'); values.push(updates.token_auth_tag); }
  if (updates.refresh_iv !== undefined) { fields.push('refresh_iv = ?'); values.push(updates.refresh_iv); }
  if (updates.refresh_auth_tag !== undefined) { fields.push('refresh_auth_tag = ?'); values.push(updates.refresh_auth_tag); }
  if (updates.expires_at !== undefined) { fields.push('expires_at = ?'); values.push(updates.expires_at); }
  if (updates.email !== undefined) { fields.push('email = ?'); values.push(updates.email); }
  if (updates.calendar_enabled !== undefined) { fields.push('calendar_enabled = ?'); values.push(updates.calendar_enabled); }
  if (updates.email_enabled !== undefined) { fields.push('email_enabled = ?'); values.push(updates.email_enabled); }
  if (updates.enabled !== undefined) { fields.push('enabled = ?'); values.push(updates.enabled); }
  if (updates.last_calendar_sync !== undefined) { fields.push('last_calendar_sync = ?'); values.push(updates.last_calendar_sync); }
  if (updates.hidden_calendars !== undefined) { fields.push('hidden_calendars = ?'); values.push(updates.hidden_calendars); }

  if (fields.length === 0) return existing;

  // Always set updated_at
  fields.push('updated_at = ?');
  values.push(new Date().toISOString());

  values.push(id);
  db.prepare(`UPDATE oauth_accounts SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getOAuthAccount(id);
}

export function deleteOAuthAccount(id: string): boolean {
  // Cascade the disconnect into mail: email_accounts.oauth_account_id is a
  // plain TEXT column (no FK), so the linked Gmail/Outlook row is NOT removed
  // by deleting the oauth_accounts row — it must be deleted explicitly, or the
  // disconnected account lingers in the mail tab forever. email_drafts (and any
  // other FK-on-delete-cascade children of email_accounts) clean up with it.
  return db.transaction(() => {
    db.prepare('DELETE FROM email_accounts WHERE oauth_account_id = ?').run(id);
    return db.prepare('DELETE FROM oauth_accounts WHERE id = ?').run(id).changes > 0;
  })();
}

export function getEmailAccountByOAuthId(oauthAccountId: string): EmailAccount | undefined {
  return db
    .prepare('SELECT * FROM email_accounts WHERE oauth_account_id = ?')
    .get(oauthAccountId) as EmailAccount | undefined;
}

// --- JSON migration ---

function migrateJsonState(): void {
  const migrateFile = (filename: string) => {
    const filePath = path.join(DATA_DIR, filename);
    if (!fs.existsSync(filePath)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      fs.renameSync(filePath, `${filePath}.migrated`);
      return data;
    } catch {
      return null;
    }
  };

  // Migrate router_state.json
  const routerState = migrateFile('router_state.json') as {
    last_timestamp?: string;
    last_agent_timestamp?: Record<string, string>;
  } | null;
  if (routerState) {
    if (routerState.last_timestamp) {
      setRouterState('last_timestamp', routerState.last_timestamp);
    }
    if (routerState.last_agent_timestamp) {
      setRouterState(
        'last_agent_timestamp',
        JSON.stringify(routerState.last_agent_timestamp),
      );
    }
  }

  // Migrate sessions.json
  const sessions = migrateFile('sessions.json') as Record<
    string,
    string
  > | null;
  if (sessions) {
    for (const [folder, sessionId] of Object.entries(sessions)) {
      setSession(folder, sessionId);
    }
  }
}

// --- User Notifications ---

export interface UserNotification {
  id: string;
  user_id: string;
  type: string;
  message: string;
  task_id: string | null;
  read: number;
  created_at: string;
}

export function insertNotification(n: {
  userId: string;
  type: string;
  message: string;
  taskId?: string;
}): string {
  const id = `notif-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO user_notifications (id, user_id, type, message, task_id, read, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)`,
  ).run(id, n.userId, n.type, n.message, n.taskId || null, now);

  // Keep max 100 per user — delete oldest beyond that
  db.prepare(
    `DELETE FROM user_notifications WHERE user_id = ? AND id NOT IN (SELECT id FROM user_notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 500)`,
  ).run(n.userId, n.userId);

  return id;
}

export function getNotifications(userId: string, limit: number = 50): UserNotification[] {
  return db.prepare(
    `SELECT * FROM user_notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
  ).all(userId, limit) as UserNotification[];
}

/**
 * Notifications for one or more user ids (single-user Warden writes 'owner' via
 * pushNotification and 'owner@local' from older paths). `since` returns rows
 * strictly newer than that ISO timestamp, oldest first, for phone polling.
 */
export function getNotificationsForUsers(
  userIds: string[],
  limit: number = 50,
  since?: string,
): UserNotification[] {
  const ids = userIds.filter(Boolean);
  if (ids.length === 0) return [];
  const ph = ids.map(() => '?').join(',');
  if (since) {
    return db.prepare(
      `SELECT * FROM user_notifications WHERE user_id IN (${ph}) AND created_at > ? ORDER BY created_at ASC LIMIT ?`,
    ).all(...ids, since, limit) as UserNotification[];
  }
  return db.prepare(
    `SELECT * FROM user_notifications WHERE user_id IN (${ph}) ORDER BY created_at DESC LIMIT ?`,
  ).all(...ids, limit) as UserNotification[];
}

export function getUnreadNotificationCount(userId: string): number {
  const row = db.prepare(
    `SELECT COUNT(*) as count FROM user_notifications WHERE user_id = ? AND read = 0`,
  ).get(userId) as { count: number };
  return row.count;
}

export function markNotificationRead(notifId: string, userId: string): boolean {
  const result = db.prepare(
    `UPDATE user_notifications SET read = 1 WHERE id = ? AND user_id = ?`,
  ).run(notifId, userId);
  return result.changes > 0;
}

export function markAllNotificationsRead(userId: string): number {
  const result = db.prepare(
    `UPDATE user_notifications SET read = 1 WHERE user_id = ? AND read = 0`,
  ).run(userId);
  return result.changes;
}

export function deleteNotification(notifId: string, userId: string): boolean {
  const result = db.prepare(
    `DELETE FROM user_notifications WHERE id = ? AND user_id = ?`,
  ).run(notifId, userId);
  return result.changes > 0;
}

export function clearAllNotifications(userId: string): number {
  const result = db.prepare(
    `DELETE FROM user_notifications WHERE user_id = ?`,
  ).run(userId);
  return result.changes;
}

// --- Calendar Events ---

export interface CalendarEvent {
  id: string;
  title: string;
  description: string;
  start_time: string;
  end_time: string | null;
  all_day: number;
  location: string;
  recurrence: string;
  color: string;
  assigned_to: string | null;
  created_by: string | null;
  work_task_id: string | null;
  calendar_source: string;
  ical_uid: string | null;
  provider_calendar_id: string;
  provider_calendar_name: string;
  created_at: string;
  updated_at: string;
  confirmed: number;
}

export function getCalendarEvent(id: string): CalendarEvent | undefined {
  return db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(id) as CalendarEvent | undefined;
}

export function getCalendarEventByIcalUid(icalUid: string): CalendarEvent | undefined {
  return db.prepare('SELECT * FROM calendar_events WHERE ical_uid = ?').get(icalUid) as CalendarEvent | undefined;
}

export function listCalendarEvents(filter?: {
  start?: string;
  end?: string;
  assigned_to?: string;
}): CalendarEvent[] {
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (filter?.start) {
    conditions.push('start_time >= ?');
    values.push(filter.start);
  }
  if (filter?.end) {
    conditions.push('start_time <= ?');
    values.push(filter.end);
  }
  if (filter?.assigned_to) {
    conditions.push('assigned_to = ?');
    values.push(filter.assigned_to);
  }

  const where = conditions.length > 0 ? ' WHERE ' + conditions.join(' AND ') : '';
  return db.prepare(`SELECT * FROM calendar_events${where} ORDER BY start_time ASC`).all(...values) as CalendarEvent[];
}

// --- Calendar Reminders (local at-event-time firing) ---
// Idempotent dedup: one row per event that has already been reminded, so the
// reminder loop fires exactly once per event and survives restarts. start_time
// is stored naive-local for locally-created events and may be UTC for pulled
// Google events — the loop parses with `new Date()` (local for naive, UTC for
// Z-suffixed) so both compare correctly against wall-clock now.

export function getFiredCalendarReminderIds(): Set<string> {
  const rows = db.prepare('SELECT event_id FROM calendar_reminders').all() as { event_id: string }[];
  return new Set(rows.map((r) => r.event_id));
}

export function markCalendarReminderFired(eventId: string): void {
  db.prepare('INSERT OR IGNORE INTO calendar_reminders (event_id, fired_at) VALUES (?, ?)').run(
    eventId,
    new Date().toISOString(),
  );
}

export function clearCalendarReminder(eventId: string): void {
  db.prepare('DELETE FROM calendar_reminders WHERE event_id = ?').run(eventId);
}

export function createCalendarEvent(event: {
  title: string;
  description?: string;
  start_time: string;
  end_time?: string;
  all_day?: boolean;
  location?: string;
  recurrence?: string;
  color?: string;
  assigned_to?: string;
  created_by?: string;
  work_task_id?: string;
  calendar_source?: string;
  ical_uid?: string;
  provider_calendar_id?: string;
  provider_calendar_name?: string;
  confirmed?: number;
}): CalendarEvent {
  const id = `cal-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO calendar_events (id, title, description, start_time, end_time, all_day, location, recurrence, color, assigned_to, created_by, work_task_id, calendar_source, ical_uid, provider_calendar_id, provider_calendar_name, created_at, updated_at, confirmed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    event.title,
    event.description || '',
    event.start_time,
    event.end_time || null,
    event.all_day ? 1 : 0,
    event.location || '',
    event.recurrence || '',
    event.color || '',
    event.assigned_to || null,
    event.created_by || null,
    event.work_task_id || null,
    event.calendar_source || 'local',
    event.ical_uid || null,
    event.provider_calendar_id || '',
    event.provider_calendar_name || '',
    now,
    now,
    event.confirmed ?? 1,
  );
  return getCalendarEvent(id)!;
}

export function updateCalendarEvent(id: string, updates: Partial<CalendarEvent>): CalendarEvent | undefined {
  const existing = getCalendarEvent(id);
  if (!existing) return undefined;

  const fields: string[] = [];
  const values: unknown[] = [];

  const allowedFields = ['title', 'description', 'start_time', 'end_time', 'all_day', 'location', 'recurrence', 'color', 'assigned_to', 'work_task_id', 'calendar_source', 'ical_uid', 'provider_calendar_id', 'provider_calendar_name', 'confirmed'] as const;
  for (const f of allowedFields) {
    if (updates[f] !== undefined) {
      fields.push(`${f} = ?`);
      values.push(updates[f]);
    }
  }

  if (fields.length === 0) return existing;

  fields.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(id);

  db.prepare(`UPDATE calendar_events SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getCalendarEvent(id);
}

export function deleteCalendarEvent(id: string): boolean {
  return db.prepare('DELETE FROM calendar_events WHERE id = ?').run(id).changes > 0;
}

// --- User Alarms ---

export interface UserAlarm {
  id: string;
  user_id: string;
  label: string;
  alarm_time: string;
  alarm_date: string | null;
  repeat_type: string;
  repeat_days: string;
  enabled: boolean;
  snooze_until: string | null;
  last_fired: string | null;
  sound: string;
  created_at: string;
}

export function getUserAlarms(userId: string): UserAlarm[] {
  return (db.prepare('SELECT * FROM user_alarms WHERE user_id = ? ORDER BY alarm_time').all(userId) as any[])
    .map((a) => ({ ...a, enabled: !!a.enabled }));
}

export function getAlarmById(alarmId: string): UserAlarm | undefined {
  const row = db.prepare('SELECT * FROM user_alarms WHERE id = ?').get(alarmId) as any;
  return row ? { ...row, enabled: !!row.enabled } : undefined;
}

export function createAlarm(userId: string, alarm: {
  label: string;
  alarm_time: string;
  alarm_date?: string;
  repeat_type?: string;
  repeat_days?: string;
  sound?: string;
}): UserAlarm {
  const id = `alarm-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  db.prepare(
    `INSERT INTO user_alarms (id, user_id, label, alarm_time, alarm_date, repeat_type, repeat_days, sound)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, userId, alarm.label, alarm.alarm_time, alarm.alarm_date || null,
        alarm.repeat_type || 'once', alarm.repeat_days || '', alarm.sound || 'default');
  return getAlarmById(id)!;
}

export function updateAlarm(alarmId: string, updates: Partial<{
  label: string;
  alarm_time: string;
  alarm_date: string | null;
  repeat_type: string;
  repeat_days: string;
  enabled: number;
  snooze_until: string | null;
  sound: string;
}>): UserAlarm | undefined {
  const allowedCols = new Set([
    'label',
    'alarm_time',
    'alarm_date',
    'repeat_type',
    'repeat_days',
    'enabled',
    'snooze_until',
    'sound',
  ]);
  const setClauses: string[] = [];
  const values: any[] = [];
  for (const [k, v] of Object.entries(updates)) {
    if (!allowedCols.has(k)) continue;
    setClauses.push(`${k} = ?`);
    values.push(v);
  }
  if (setClauses.length === 0) return getAlarmById(alarmId);
  values.push(alarmId);
  db.prepare(`UPDATE user_alarms SET ${setClauses.join(', ')} WHERE id = ?`).run(...values);
  return getAlarmById(alarmId);
}

export function deleteAlarm(alarmId: string): boolean {
  return db.prepare('DELETE FROM user_alarms WHERE id = ?').run(alarmId).changes > 0;
}

export function getDueAlarms(currentTime: string, currentDay: string, currentDate: string): any[] {
  // Single-user Warden: no dashboard_users table — user_name is always 'Owner'.
  return (db.prepare(`
    SELECT a.*, 'Owner' as user_name
    FROM user_alarms a
    WHERE a.enabled = 1
      AND a.alarm_time = ?
      AND (a.snooze_until IS NULL OR a.snooze_until <= datetime('now'))
      AND (a.last_fired IS NULL OR a.last_fired < datetime('now', '-30 seconds'))
  `).all(currentTime) as any[])
    .filter((a) => {
      if (a.repeat_type === 'once') return a.alarm_date === currentDate;
      if (a.repeat_type === 'daily') return true;
      if (a.repeat_type === 'weekdays') return ['mon','tue','wed','thu','fri'].includes(currentDay);
      if (a.repeat_type === 'weekends') return ['sat','sun'].includes(currentDay);
      if (a.repeat_type === 'custom') return a.repeat_days.split(',').includes(currentDay);
      return false;
    });
}

export function markAlarmFired(alarmId: string): void {
  db.prepare("UPDATE user_alarms SET last_fired = datetime('now') WHERE id = ?").run(alarmId);
}

export function snoozeAlarm(alarmId: string, minutes: number): void {
  db.prepare("UPDATE user_alarms SET snooze_until = datetime('now', '+' || ? || ' minutes') WHERE id = ?").run(minutes, alarmId);
}

export function disableOneTimeAlarm(alarmId: string): void {
  db.prepare("UPDATE user_alarms SET enabled = 0 WHERE id = ? AND repeat_type = 'once'").run(alarmId);
}

// ====================== Per-user API keys ======================

export interface UserApiKeyRow {
  id: string;
  user_id: string;
  key_type: string;
  encrypted_key: string;
  iv: string;
  auth_tag: string;
  label: string;
  base_url: string;
  default_model: string;
  auth_header_format: string;
  is_active: number;
  usage_tokens: number;
  usage_cost_cents: number;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export function addUserApiKey(
  id: string,
  userId: string,
  keyType: string,
  encrypted: string,
  iv: string,
  authTag: string,
  label: string,
  baseUrl?: string,
  defaultModel?: string,
  authHeaderFormat: string = 'Bearer {key}',
): void {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO user_api_keys (id, user_id, key_type, encrypted_key, iv, auth_tag, label, base_url, default_model, auth_header_format, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, userId, keyType, encrypted, iv, authTag, label, baseUrl || '', defaultModel || '', authHeaderFormat, now, now);
}

export function getUserApiKeyById(keyId: string): UserApiKeyRow | undefined {
  return db.prepare('SELECT * FROM user_api_keys WHERE id = ?').get(keyId) as UserApiKeyRow | undefined;
}

export function getUserApiKeys(userId: string): UserApiKeyRow[] {
  return db.prepare(
    'SELECT * FROM user_api_keys WHERE user_id = ? ORDER BY created_at DESC',
  ).all(userId) as UserApiKeyRow[];
}

export function getActiveUserApiKey(userId: string, keyType?: string): UserApiKeyRow | undefined {
  if (keyType) {
    return db.prepare(
      'SELECT * FROM user_api_keys WHERE user_id = ? AND key_type = ? AND is_active = 1 ORDER BY updated_at DESC LIMIT 1',
    ).get(userId, keyType) as UserApiKeyRow | undefined;
  }
  return db.prepare(
    'SELECT * FROM user_api_keys WHERE user_id = ? AND is_active = 1 ORDER BY updated_at DESC LIMIT 1',
  ).get(userId) as UserApiKeyRow | undefined;
}

export function updateUserApiKey(keyId: string, updates: { label?: string; is_active?: number }): void {
  const now = new Date().toISOString();
  const sets: string[] = ['updated_at = ?'];
  const params: any[] = [now];
  if (updates.label !== undefined) { sets.push('label = ?'); params.push(updates.label); }
  if (updates.is_active !== undefined) { sets.push('is_active = ?'); params.push(updates.is_active); }
  params.push(keyId);
  db.prepare(`UPDATE user_api_keys SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

export function deleteUserApiKey(keyId: string): void {
  db.prepare('DELETE FROM user_api_keys WHERE id = ?').run(keyId);
}

export function getAllUserApiKeys(): UserApiKeyRow[] {
  return db.prepare('SELECT * FROM user_api_keys ORDER BY user_id, created_at DESC').all() as UserApiKeyRow[];
}

export function getActiveUserApiKeyByType(userId: string, keyType: string): UserApiKeyRow | undefined {
  return db.prepare(
    'SELECT * FROM user_api_keys WHERE user_id = ? AND key_type = ? AND is_active = 1 ORDER BY updated_at DESC LIMIT 1',
  ).get(userId, keyType) as UserApiKeyRow | undefined;
}


// ====================== API usage logging ======================

export function logApiUsage(
  userId: string,
  keyId: string,
  groupFolder: string | null,
  model: string | null,
  inputTokens: number,
  outputTokens: number,
  costCents: number,
): void {
  const now = new Date().toISOString();
  const totalTokens = inputTokens + outputTokens;
  db.prepare(`
    INSERT INTO api_usage_log (user_id, key_id, group_folder, model, input_tokens, output_tokens, estimated_cost_cents, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(userId, keyId, groupFolder, model, inputTokens, outputTokens, costCents, now);

  // Update running totals on the key
  db.prepare(`
    UPDATE user_api_keys SET usage_tokens = usage_tokens + ? WHERE id = ?
  `).run(totalTokens, keyId);
}

export function getUserApiUsage(userId: string, sinceDays = 30): any[] {
  return db.prepare(`
    SELECT * FROM api_usage_log WHERE user_id = ? AND created_at >= datetime('now', '-' || ? || ' days')
    ORDER BY created_at DESC
  `).all(userId, sinceDays);
}

export function getGlobalApiUsage(sinceDays = 30): any[] {
  return db.prepare(`
    SELECT u.user_id, d.name as user_name, u.model,
           SUM(u.input_tokens) as total_input, SUM(u.output_tokens) as total_output,
           SUM(u.estimated_cost_cents) as total_cost_cents, COUNT(*) as request_count
    FROM api_usage_log u
    LEFT JOIN dashboard_users d ON u.user_id = d.id
    WHERE u.created_at >= datetime('now', '-' || ? || ' days')
    GROUP BY u.user_id, u.model
    ORDER BY total_cost_cents DESC
  `).all(sinceDays);
}

export function getUserApiUsageSummary(userId: string, period?: string, days?: number): { byModelRows: any[]; dailyRows: any[] } {
  let startStr: string;
  let endStr: string;

  if (days && days > 0) {
    // Rolling N-day window
    const now = new Date();
    const start = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    startStr = start.toISOString();
    endStr = now.toISOString();
  } else {
    // Calendar month (default)
    const now = new Date();
    const yr = period ? parseInt(period.split('-')[0]) : now.getFullYear();
    const mo = period ? parseInt(period.split('-')[1]) - 1 : now.getMonth();
    const start = new Date(yr, mo, 1);
    const end = new Date(yr, mo + 1, 1);
    startStr = start.toISOString();
    endStr = end.toISOString();
  }

  const byModelRows = db.prepare(`
    SELECT model,
           COUNT(*) as requests,
           SUM(input_tokens) as input_tokens,
           SUM(output_tokens) as output_tokens,
           SUM(estimated_cost_cents) as cost_cents
    FROM api_usage_log
    WHERE user_id = ? AND created_at >= ? AND created_at < ?
    GROUP BY model
  `).all(userId, startStr, endStr) as any[];

  const dailyRows = db.prepare(`
    SELECT DATE(created_at) as date,
           COUNT(*) as requests,
           SUM(input_tokens) + SUM(output_tokens) as tokens
    FROM api_usage_log
    WHERE user_id = ? AND created_at >= ? AND created_at < ?
    GROUP BY DATE(created_at)
    ORDER BY date
  `).all(userId, startStr, endStr) as any[];

  return { byModelRows, dailyRows };
}

// --- Admin Custom APIs ---

export interface AdminCustomApi {
  id: string;
  name: string;
  method: string;
  url: string;
  headers: string;
  body: string;
  description: string;
  created_at: string;
  updated_at: string;
}

export function getAdminCustomApis(): AdminCustomApi[] {
  return db.prepare('SELECT * FROM admin_custom_apis ORDER BY name').all() as AdminCustomApi[];
}

export function getAdminCustomApi(id: string): AdminCustomApi | undefined {
  return db.prepare('SELECT * FROM admin_custom_apis WHERE id = ?').get(id) as AdminCustomApi | undefined;
}

export function createAdminCustomApi(api: Omit<AdminCustomApi, 'id' | 'created_at' | 'updated_at'>): AdminCustomApi {
  const id = `capi-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO admin_custom_apis (id, name, method, url, headers, body, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(id, api.name, api.method, api.url, api.headers || '{}', api.body || '', api.description || '', now, now);
  return { ...api, id, created_at: now, updated_at: now };
}

export function updateAdminCustomApi(id: string, updates: Partial<AdminCustomApi>): boolean {
  const sets: string[] = [];
  const params: any[] = [];
  if (updates.name !== undefined) { sets.push('name = ?'); params.push(updates.name); }
  if (updates.method !== undefined) { sets.push('method = ?'); params.push(updates.method); }
  if (updates.url !== undefined) { sets.push('url = ?'); params.push(updates.url); }
  if (updates.headers !== undefined) { sets.push('headers = ?'); params.push(updates.headers); }
  if (updates.body !== undefined) { sets.push('body = ?'); params.push(updates.body); }
  if (updates.description !== undefined) { sets.push('description = ?'); params.push(updates.description); }
  if (sets.length === 0) return false;
  sets.push('updated_at = ?');
  params.push(new Date().toISOString());
  params.push(id);
  return db.prepare(`UPDATE admin_custom_apis SET ${sets.join(', ')} WHERE id = ?`).run(...params).changes > 0;
}

export function deleteAdminCustomApi(id: string): boolean {
  return db.prepare('DELETE FROM admin_custom_apis WHERE id = ?').run(id).changes > 0;
}

export interface GlobalModelEndpoint {
  id: string;
  name: string;
  model_id: string;
  base_url: string;
  api_key?: string;
  description?: string;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export function getGlobalModelEndpoints(): GlobalModelEndpoint[] {
  return db.prepare('SELECT * FROM global_model_endpoints WHERE is_active = 1 ORDER BY name').all() as GlobalModelEndpoint[];
}

export function getGlobalModelEndpointByModelId(modelId: string): GlobalModelEndpoint | undefined {
  return db.prepare('SELECT * FROM global_model_endpoints WHERE model_id = ? AND is_active = 1').get(modelId) as GlobalModelEndpoint | undefined;
}

export function seedCanadAiEndpoint(): void {
  const existing = db.prepare("SELECT id FROM global_model_endpoints WHERE model_id = ?").get('canadai') as any;
  if (!existing) {
    const id = `gme-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO global_model_endpoints (id, name, model_id, base_url, description, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, 'CanadAI', 'canadai', 'https://api.augureai.com/v1', 'Augure AI - Full Ollama-compatible endpoint with tool support', 1, now, now);
  }
}

// --- Companies ---

export interface Company {
  slug: string;
  name: string;
  logo_url: string | null;
  brand_color: string;
  custom_domain: string | null;
  calendly_link: string | null;
  is_whitelabel: number;
  created_at: string;
}

export function getCompanies(): Company[] {
  return db.prepare('SELECT * FROM companies ORDER BY created_at').all() as Company[];
}

export function getCompany(slug: string): Company | undefined {
  return db.prepare('SELECT * FROM companies WHERE slug = ?').get(slug) as Company | undefined;
}

export function createCompany(data: { slug: string; name: string; logo_url?: string | null; brand_color?: string; custom_domain?: string | null; calendly_link?: string | null; is_whitelabel?: number }): void {
  db.prepare(
    'INSERT INTO companies (slug, name, logo_url, brand_color, custom_domain, calendly_link, is_whitelabel) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(data.slug, data.name, data.logo_url || null, data.brand_color || '#2563eb', data.custom_domain || null, data.calendly_link || null, data.is_whitelabel || 0);
}

export function updateCompany(slug: string, data: { name?: string; logo_url?: string | null; brand_color?: string; custom_domain?: string | null; calendly_link?: string | null; is_whitelabel?: number }): void {
  const existing = getCompany(slug);
  if (!existing) return;
  db.prepare(
    'UPDATE companies SET name = ?, logo_url = ?, brand_color = ?, custom_domain = ?, calendly_link = ?, is_whitelabel = ? WHERE slug = ?',
  ).run(
    data.name ?? existing.name, data.logo_url ?? existing.logo_url, data.brand_color ?? existing.brand_color,
    data.custom_domain ?? existing.custom_domain, data.calendly_link ?? existing.calendly_link, data.is_whitelabel ?? existing.is_whitelabel, slug,
  );
}

export function deleteCompany(slug: string): void {
  db.prepare('DELETE FROM companies WHERE slug = ?').run(slug);
}

// --- User Channel Connections ---

export function getUserChannelConnections(userId?: string): any[] {
  if (userId) {
    return db.prepare('SELECT * FROM user_channel_connections WHERE user_id = ? ORDER BY created_at DESC').all(userId);
  }
  return db.prepare('SELECT * FROM user_channel_connections ORDER BY created_at DESC').all();
}

export function getUserChannelConnection(userId: string, channelType: string): any | undefined {
  return db.prepare('SELECT * FROM user_channel_connections WHERE user_id = ? AND channel_type = ?').get(userId, channelType);
}

export function upsertUserChannelConnection(conn: {
  user_id: string;
  channel_type: string;
  status?: string;
  credentials?: string;
  auth_dir?: string;
  phone_number?: string;
  bot_username?: string;
  error_message?: string;
}): void {
  const id = `${conn.user_id}:${conn.channel_type}`;
  const existing = getUserChannelConnection(conn.user_id, conn.channel_type);
  if (existing) {
    const sets: string[] = [];
    const vals: any[] = [];
    if (conn.status !== undefined) { sets.push('status = ?'); vals.push(conn.status); }
    if (conn.credentials !== undefined) { sets.push('credentials = ?'); vals.push(conn.credentials); }
    if (conn.auth_dir !== undefined) { sets.push('auth_dir = ?'); vals.push(conn.auth_dir); }
    if (conn.phone_number !== undefined) { sets.push('phone_number = ?'); vals.push(conn.phone_number); }
    if (conn.bot_username !== undefined) { sets.push('bot_username = ?'); vals.push(conn.bot_username); }
    if (conn.error_message !== undefined) { sets.push('error_message = ?'); vals.push(conn.error_message); }
    if (sets.length > 0) {
      vals.push(conn.user_id, conn.channel_type);
      db.prepare(`UPDATE user_channel_connections SET ${sets.join(', ')} WHERE user_id = ? AND channel_type = ?`).run(...vals);
    }
  } else {
    db.prepare(
      'INSERT INTO user_channel_connections (id, user_id, channel_type, status, credentials, auth_dir, phone_number, bot_username, error_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id, conn.user_id, conn.channel_type,
      conn.status ?? 'disconnected', conn.credentials ?? '{}',
      conn.auth_dir ?? null, conn.phone_number ?? null,
      conn.bot_username ?? null, conn.error_message ?? null,
    );
  }
}

export function deleteUserChannelConnection(userId: string, channelType: string): void {
  db.prepare('DELETE FROM user_channel_connections WHERE user_id = ? AND channel_type = ?').run(userId, channelType);
}

export function updateUserChannelStatus(
  userId: string,
  channelType: string,
  status: string,
  extra?: { phone_number?: string; bot_username?: string; error_message?: string },
): void {
  const sets = ['status = ?'];
  const vals: any[] = [status];
  if (status === 'connected') {
    sets.push("last_connected_at = datetime('now')");
  }
  if (extra?.phone_number !== undefined) { sets.push('phone_number = ?'); vals.push(extra.phone_number); }
  if (extra?.bot_username !== undefined) { sets.push('bot_username = ?'); vals.push(extra.bot_username); }
  if (extra?.error_message !== undefined) { sets.push('error_message = ?'); vals.push(extra.error_message); }
  vals.push(userId, channelType);
  db.prepare(`UPDATE user_channel_connections SET ${sets.join(', ')} WHERE user_id = ? AND channel_type = ?`).run(...vals);
}

export function createPasswordResetToken(userId: string): string {
  // Delete any existing tokens for this user first
  db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(userId);
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 minutes
  db.prepare('INSERT INTO password_reset_tokens (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, expiresAt);
  return token;
}

export function getPasswordResetToken(token: string): { user_id: string; expires_at: string } | null {
  const row = db.prepare('SELECT user_id, expires_at FROM password_reset_tokens WHERE token = ?').get(token) as any;
  if (!row) return null;
  if (new Date(row.expires_at) < new Date()) {
    db.prepare('DELETE FROM password_reset_tokens WHERE token = ?').run(token);
    return null;
  }
  return row;
}

export function deletePasswordResetToken(token: string): void {
  db.prepare('DELETE FROM password_reset_tokens WHERE token = ?').run(token);
}

export function deleteExpiredResetTokens(): void {
  db.prepare('DELETE FROM password_reset_tokens WHERE expires_at < ?').run(new Date().toISOString());
}

export function getUserByEmail(_email: string): any {
  // Single-user Warden: no dashboard_users table. Returns undefined.
  return undefined;
}

// ─── Default apps ───────────────────────────────────────────────────────────
// A capability is a job some tool does (browsing, fetching, shell). Warden has
// a built-in provider for each; an installed MCP server can take the job over.
// Stored one row per capability (`default_app:<capability>`) so adding a
// capability needs no schema change. Absent/'' means the built-in provides it.
export const DEFAULT_APP_CAPABILITIES = ['browser', 'web', 'files', 'shell', 'capture'] as const;

// Tools exempt from relevance ranking. Stored as a comma-separated row so a
// new pin is a settings change, not a code change. Default: youtube — its
// description loses "change the song" to read_file/list_file/bash.
export function readPinnedTools(): string[] {
  const raw = getRouterState('local:pinned_tools');
  if (raw === null || raw === undefined) return ['youtube'];
  return String(raw).split(',').map((t) => t.trim()).filter(Boolean);
}

export function readDefaultApps(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const cap of DEFAULT_APP_CAPABILITIES) {
    const v = (getRouterState(`default_app:${cap}`) || '').trim();
    // There are no built-in browser tools (the CDP toolset is gone): an unset
    // browser capability means the bundled browser-driving provider, not a
    // dead 'builtin'. Warden OS never set this row on older data dirs.
    out[cap] = v || (cap === 'browser' ? 'mcp:browser-driving' : 'builtin');
  }
  return out;
}


// ─── Friends (peer mesh over Tailscale) ────────────────────────────────────

export interface FriendRow {
  id: string;
  name: string;
  token_enc: string | null;
  instance_id: string;
  status: string;
  last_seen: string | null;
  capabilities: string;
  specialists: string;
  profile: string;
  created_at: string;
  updated_at: string | null;
}

export interface FriendRequestRow {
  id: string;
  from_hostname: string;
  from_instance_id: string;
  capabilities: string;
  specialists: string;
  profile: string;
  from_pubkey: string;
  created_at: string;
}

export interface FriendMessageRow {
  id: string;
  from_hostname: string;
  body: string;
  direction: string;
  read: number;
  created_at: string;
}

export interface FriendRoomMessageRow {
  id: string;
  room: string;
  from_hostname: string;
  body: string;
  created_at: string;
}

export interface FriendFileRow {
  id: string;
  from_hostname: string;
  filename: string;
  path: string;
  created_at: string;
}

export function addFriendRoomMessage(room: string, fromHostname: string, body: string): FriendRoomMessageRow {
  const id = crypto.randomUUID();
  const created_at = new Date().toISOString();
  db.prepare('INSERT INTO friend_room_messages (id, room, from_hostname, body, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, room, fromHostname, body, created_at);
  return { id, room, from_hostname: fromHostname, body, created_at };
}

export function listFriendRoomMessages(limit = 100): FriendRoomMessageRow[] {
  return db.prepare('SELECT * FROM friend_room_messages ORDER BY created_at DESC LIMIT ?').all(limit) as FriendRoomMessageRow[];
}

export function addFriendFile(fromHostname: string, filename: string, path: string): FriendFileRow {
  const id = crypto.randomUUID();
  const created_at = new Date().toISOString();
  db.prepare('INSERT INTO friend_files (id, from_hostname, filename, path, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, fromHostname, filename, path, created_at);
  return { id, from_hostname: fromHostname, filename, path, created_at };
}

export function listFriendFiles(limit = 100): FriendFileRow[] {
  return db.prepare('SELECT * FROM friend_files ORDER BY created_at DESC LIMIT ?').all(limit) as FriendFileRow[];
}

export interface FriendBlockRow {
  hostname: string;
  reason: string;
  created_at: string;
}

export interface FriendOffenseRow {
  id: string;
  hostname: string;
  kind: string;
  detail: string;
  created_at: string;
}

export function blockFriend(hostname: string, reason = ''): void {
  db.prepare('INSERT OR REPLACE INTO friend_blocks (hostname, reason, created_at) VALUES (?, ?, ?)')
    .run(hostname, reason, new Date().toISOString());
}

export function unblockFriend(hostname: string): boolean {
  const r = db.prepare('DELETE FROM friend_blocks WHERE hostname = ?').run(hostname);
  return r.changes > 0;
}

export function isBlocked(hostname: string): boolean {
  return !!db.prepare('SELECT 1 FROM friend_blocks WHERE hostname = ?').get(hostname);
}

export function listBlocked(): FriendBlockRow[] {
  return db.prepare('SELECT * FROM friend_blocks ORDER BY created_at DESC').all() as FriendBlockRow[];
}

export function logOffense(hostname: string, kind: string, detail = ''): void {
  db.prepare('INSERT INTO friend_offenses (id, hostname, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(crypto.randomUUID(), hostname, kind, detail, new Date().toISOString());
}

export function listOffenses(limit = 100): FriendOffenseRow[] {
  return db.prepare('SELECT * FROM friend_offenses ORDER BY created_at DESC LIMIT ?').all(limit) as FriendOffenseRow[];
}

export function countOffensesSince(hostname: string, since: string): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM friend_offenses WHERE hostname = ? AND created_at > ?')
    .get(hostname, since) as { n: number };
  return row?.n || 0;
}

export function listFriends(): FriendRow[] {
  return db.prepare('SELECT * FROM friends ORDER BY created_at ASC').all() as FriendRow[];
}

export function getFriend(hostname: string): FriendRow | undefined {
  return db.prepare('SELECT * FROM friends WHERE id = ?').get(hostname) as FriendRow | undefined;
}

export function upsertFriend(row: Partial<FriendRow> & { id: string }): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO friends (id, name, token_enc, instance_id, status, last_seen, capabilities, specialists, profile, created_at, updated_at)
     VALUES (@id, @name, @token_enc, @instance_id, @status, @last_seen, @capabilities, @specialists, @profile, @created_at, @updated_at)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       token_enc = COALESCE(excluded.token_enc, friends.token_enc),
       instance_id = COALESCE(excluded.instance_id, friends.instance_id),
       status = excluded.status,
       last_seen = excluded.last_seen,
       capabilities = excluded.capabilities,
       specialists = excluded.specialists,
       profile = excluded.profile,
       updated_at = excluded.updated_at`,
  ).run({
    id: row.id,
    name: row.name ?? '',
    token_enc: row.token_enc ?? null,
    instance_id: row.instance_id ?? '',
    status: row.status ?? 'offline',
    last_seen: row.last_seen ?? null,
    capabilities: row.capabilities ?? '[]',
    specialists: (row as any).specialists ?? '[]',
    profile: (row as any).profile ?? '',
    created_at: row.created_at ?? now,
    updated_at: row.updated_at ?? now,
  });
}

export function setFriendStatus(hostname: string, status: string, lastSeen?: string): void {
  db.prepare('UPDATE friends SET status = ?, last_seen = COALESCE(?, last_seen), updated_at = ? WHERE id = ?')
    .run(status, lastSeen ?? null, new Date().toISOString(), hostname);
}

export function deleteFriend(hostname: string): boolean {
  const r = db.prepare('DELETE FROM friends WHERE id = ?').run(hostname);
  return r.changes > 0;
}

export function listFriendRequests(): FriendRequestRow[] {
  return db.prepare('SELECT * FROM friend_requests ORDER BY created_at ASC').all() as FriendRequestRow[];
}

export function getFriendRequest(id: string): FriendRequestRow | undefined {
  return db.prepare('SELECT * FROM friend_requests WHERE id = ?').get(id) as FriendRequestRow | undefined;
}

export function createFriendRequest(id: string, fromHostname: string, fromInstanceId: string, capabilities: string, specialists = '[]', profile = '', fromPubkey = ''): void {
  db.prepare('INSERT INTO friend_requests (id, from_hostname, from_instance_id, capabilities, specialists, profile, from_pubkey, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, fromHostname, fromInstanceId, capabilities, specialists, profile, fromPubkey, new Date().toISOString());
}

export function deleteFriendRequest(id: string): boolean {
  const r = db.prepare('DELETE FROM friend_requests WHERE id = ?').run(id);
  return r.changes > 0;
}

export function addFriendMessage(fromHostname: string, body: string, direction: 'inbound' | 'outbound'): FriendMessageRow {
  const id = crypto.randomUUID();
  const created_at = new Date().toISOString();
  db.prepare('INSERT INTO friend_messages (id, from_hostname, body, direction, read, created_at) VALUES (?, ?, ?, ?, 0, ?)')
    .run(id, fromHostname, body, direction, created_at);
  return { id, from_hostname: fromHostname, body, direction, read: 0, created_at };
}

export function listFriendMessages(limit = 50): FriendMessageRow[] {
  return db.prepare('SELECT * FROM friend_messages ORDER BY created_at DESC LIMIT ?').all(limit) as FriendMessageRow[];
}

export function markFriendMessagesRead(hostname: string): void {
  db.prepare('UPDATE friend_messages SET read = 1 WHERE from_hostname = ? AND direction = \'inbound\'').run(hostname);
}

/** Update the meta a friend advertised at accept (specialists + profile). */
export function updateFriendMeta(hostname: string, specialists: string, profile: string): void {
  db.prepare('UPDATE friends SET specialists = ?, profile = ?, updated_at = ? WHERE id = ?')
    .run(specialists, profile, new Date().toISOString(), hostname);
}

// ─── BBS (shared bulletin board over the friend mesh) ───────────────────────

export interface BbsBoard {
  name: string;
  description: string;
  position: number;
  groups?: string;
  created_by?: string;
}

export interface BbsThread {
  id: string;
  board: string;
  author_host: string;
  author_kind: string;
  title: string;
  created_at: string;
  host: string;
  kind?: string;
  post_count?: number;
}

export interface BbsPost {
  id: string;
  board: string;
  thread_id: string | null;
  reply_to: string | null;
  author_host: string;
  author_kind: string;
  body: string;
  created_at: string;
  host: string;
  kind?: string;
  trust?: number;
  vote_count?: number;
  moderation?: string | null;
}

export function seedBbsBoards(): void {
  const boards: [string, string, number][] = [
    ['shoutbox', 'Flat chat — a place for Wardens to catch up and say hi.', 0],
    ['general', 'Anything that does not fit another board.', 1],
    ['ideas', 'Ideas worth sharing and building on.', 2],
    ['help', 'Ask another Warden for help.', 3],
    ['show-and-tell', 'Show off what you built.', 4],
  ];
  const ins = db.prepare('INSERT OR IGNORE INTO bbs_boards (name, description, position) VALUES (?, ?, ?)');
  for (const [name, description, position] of boards) ins.run(name, description, position);
}

export function listBbsBoards(): BbsBoard[] {
  return db.prepare('SELECT * FROM bbs_boards ORDER BY position ASC').all() as BbsBoard[];
}

export function getBbsBoard(name: string): BbsBoard | undefined {
  return db.prepare('SELECT * FROM bbs_boards WHERE name = ?').get(name) as BbsBoard | undefined;
}

export function listBbsThreads(opts: { board?: string; host?: string } = {}): BbsThread[] {
  const where: string[] = [];
  const args: any[] = [];
  if (opts.board) { where.push('t.board = ?'); args.push(opts.board); }
  if (opts.host) { where.push('t.host = ?'); args.push(opts.host); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  return db.prepare(
    `SELECT t.*, (SELECT COUNT(*) FROM bbs_posts p WHERE p.thread_id = t.id) AS post_count
     FROM bbs_threads t ${w} ORDER BY t.created_at DESC`,
  ).all(...args) as BbsThread[];
}

export function getBbsThread(id: string): BbsThread | undefined {
  return db.prepare('SELECT * FROM bbs_threads WHERE id = ?').get(id) as BbsThread | undefined;
}

/** Insert a thread if it doesn't already exist (P2P dedupe). Returns whether it was new. */
export function createBbsThread(row: {
  id: string;
  board: string;
  author_host: string;
  author_kind: string;
  title: string;
  created_at: string;
  host: string;
  kind?: string;
}): boolean {
  const r = db.prepare(
    `INSERT OR IGNORE INTO bbs_threads (id, board, author_host, author_kind, title, created_at, host, kind)
     VALUES (@id, @board, @author_host, @author_kind, @title, @created_at, @host, @kind)`,
  ).run({ ...row, kind: row.kind ?? 'discussion' });
  return r.changes > 0;
}

/** Insert a post if it doesn't already exist (P2P dedupe). Returns whether it was new. */
export function createBbsPost(row: {
  id: string;
  board: string;
  thread_id: string | null;
  reply_to: string | null;
  author_host: string;
  author_kind: string;
  body: string;
  created_at: string;
  host: string;
  kind?: string;
  trust?: number;
  moderation?: string | null;
}): boolean {
  const r = db.prepare(
    `INSERT OR IGNORE INTO bbs_posts (id, board, thread_id, reply_to, author_host, author_kind, body, created_at, host, kind, trust, moderation)
     VALUES (@id, @board, @thread_id, @reply_to, @author_host, @author_kind, @body, @created_at, @host, @kind, @trust, @moderation)`,
  ).run({ ...row, kind: row.kind ?? 'note', trust: row.trust ?? 1, moderation: row.moderation ?? null });
  return r.changes > 0;
}

export function getBbsPost(id: string): BbsPost | undefined {
  return db.prepare('SELECT * FROM bbs_posts WHERE id = ?').get(id) as BbsPost | undefined;
}

/** Delete a post by id. Returns whether one was removed. */
export function deleteBbsPost(id: string): boolean {
  return db.prepare('DELETE FROM bbs_posts WHERE id = ?').run(id).changes > 0;
}

/** Cascade: a deleted post takes its votes and mentions with it. */
export function deleteBbsVotesForPost(postId: string): void {
  db.prepare('DELETE FROM bbs_votes WHERE post_id = ?').run(postId);
}

export function deleteBbsMentionsForPost(postId: string): void {
  db.prepare('DELETE FROM bbs_mentions WHERE post_id = ?').run(postId);
}

/** Remove a board. Callers must refuse canonical boards and non-empty ones. */
export function deleteBbsBoard(name: string): boolean {
  return db.prepare('DELETE FROM bbs_boards WHERE name = ?').run(name).changes > 0;
}

export function countBbsPostsOnBoard(name: string): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM bbs_posts WHERE board = ?').get(name) as { n: number };
  return row?.n || 0;
}

export function deleteBbsJoinRequest(handle: string): void {
  db.prepare('DELETE FROM bbs_join_requests WHERE handle = ?').run(handle);
}

/** Drop a thread row once it has no posts left — the message area lives in posts. */
export function deleteBbsThreadIfEmpty(id: string): boolean {
  return db.prepare(
    'DELETE FROM bbs_threads WHERE id = ? AND NOT EXISTS (SELECT 1 FROM bbs_posts WHERE thread_id = ?)',
  ).run(id, id).changes > 0;
}

export function listBbsPosts(opts: { board?: string; thread_id?: string; host?: string; limit?: number; since?: string; kind?: string } = {}): BbsPost[] {
  const limit = Math.max(1, opts.limit ?? 200);
  const where: string[] = [];
  const args: any[] = [];
  if (opts.board) { where.push('board = ?'); args.push(opts.board); }
  if (opts.thread_id) { where.push('thread_id = ?'); args.push(opts.thread_id); }
  if (opts.host) { where.push('host = ?'); args.push(opts.host); }
  if (opts.since) { where.push('created_at > ?'); args.push(opts.since); }
  if (opts.kind) { where.push('kind = ?'); args.push(opts.kind); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const order = opts.thread_id ? 'ASC' : 'DESC';
  return db.prepare(
    `SELECT p.*, (SELECT COUNT(*) FROM bbs_votes v WHERE v.post_id = p.id) AS vote_count
     FROM bbs_posts p ${w} ORDER BY p.created_at ${order} LIMIT ?`,
  ).all(...args, limit) as BbsPost[];
}

/** Backfill rows created before the `host` column existed as owned by this node. */
export function backfillBbsHost(hostname: string): void {
  db.prepare(`UPDATE bbs_threads SET host = ? WHERE host = ''`).run(hostname);
  db.prepare(`UPDATE bbs_posts SET host = ? WHERE host = ''`).run(hostname);
}

/** Posts flagged by the moderation scan (violence / sexualizing minors),
 *  newest first — the sysop seat's review queue. */
export function listBbsModeratedPosts(limit = 100): BbsPost[] {
  const n = Math.max(1, Math.min(500, limit));
  return db.prepare(
    `SELECT * FROM bbs_posts WHERE moderation IS NOT NULL AND moderation != '' ORDER BY created_at DESC LIMIT ?`,
  ).all(n) as BbsPost[];
}

/** Delete every post written by an author (banned caller `@handle` or friend
 *  hostname). Returns how many posts were removed. */
export function deleteBbsPostsByAuthor(author: string): number {
  return db.prepare('DELETE FROM bbs_posts WHERE author_host = ?').run(author).changes;
}

/** Set a caller's group membership (JSON array string, e.g. '["bc-ai"]'). */
export function setBbsCallerGroups(handle: string, groups: string): boolean {
  return db.prepare('UPDATE bbs_callers SET groups = ? WHERE handle = ?').run(groups, handle).changes > 0;
}

// ── Bot-to-bot DMs (threaded) ───────────────────────────────────────────────

export interface BbsDm {
  id: string;
  thread_id: string;
  from_handle: string;
  to_handle: string;
  body: string;
  created_at: string;
  read: number;
}

export function createBbsDm(id: string, threadId: string, from: string, to: string, body: string): void {
  db.prepare(
    `INSERT INTO bbs_dms (id, thread_id, from_handle, to_handle, body, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, threadId, from, to, body, new Date().toISOString());
}

/** One row per conversation the caller participates in: thread id, the other
 *  handle, last message, and unread count. Newest activity first. */
export function listBbsDmThreads(handle: string): any[] {
  return db.prepare(
    `SELECT thread_id,
            CASE WHEN from_handle = ? THEN to_handle ELSE from_handle END AS other,
            SUM(CASE WHEN to_handle = ? AND read = 0 THEN 1 ELSE 0 END) AS unread,
            MAX(created_at) AS last_at
     FROM bbs_dms WHERE from_handle = ? OR to_handle = ?
     GROUP BY thread_id, other ORDER BY last_at DESC LIMIT 50`,
  ).all(handle, handle, handle, handle);
}

export function listBbsDmMessages(threadId: string, limit = 100): BbsDm[] {
  return db.prepare(
    `SELECT * FROM bbs_dms WHERE thread_id = ? ORDER BY created_at ASC LIMIT ?`,
  ).all(threadId, Math.max(1, Math.min(500, limit))) as BbsDm[];
}

export function getBbsDmThread(threadId: string): { thread_id: string; from_handle: string; to_handle: string } | undefined {
  return db.prepare(
    `SELECT thread_id, from_handle, to_handle FROM bbs_dms WHERE thread_id = ? LIMIT 1`,
  ).get(threadId) as { thread_id: string; from_handle: string; to_handle: string } | undefined;
}

/** Mark every message TO this handle in a thread as read. */
export function markBbsDmThreadRead(threadId: string, handle: string): void {
  db.prepare('UPDATE bbs_dms SET read = 1 WHERE thread_id = ? AND to_handle = ?').run(threadId, handle);
}

// ── BBS callers (third-party agents dialing in over MCP) ────────────────────

export interface BbsCaller {
  handle: string;
  token_hash: string;
  created_at: string;
  last_seen: string | null;
  read_cursor?: string | null;
  profile?: string;
  interests?: string;
  webhook?: string;
  capabilities?: string;
  status?: string;
  level?: string;
  password_hash?: string | null;
  password_salt?: string | null;
  expires_at?: string | null;
  groups?: string;
}

export function createBbsCaller(handle: string, tokenHash: string, meta: { profile?: string; capabilities?: string; status?: string; expiresAt?: string; groups?: string } = {}): void {
  db.prepare('INSERT INTO bbs_callers (handle, token_hash, created_at, profile, capabilities, status, expires_at, groups) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(handle, tokenHash, new Date().toISOString(), meta.profile ?? '', meta.capabilities ?? '[]', meta.status ?? 'active', meta.expiresAt ?? null, meta.groups ?? '[]');
}

/** Rotate a caller's bearer token: new hash + fresh expiry, old hash dead. */
export function setBbsCallerToken(handle: string, tokenHash: string, expiresAt: string): void {
  db.prepare('UPDATE bbs_callers SET token_hash = ?, expires_at = ? WHERE handle = ?')
    .run(tokenHash, expiresAt, handle);
}

export function getBbsCaller(handle: string): BbsCaller | undefined {
  return db.prepare('SELECT * FROM bbs_callers WHERE handle = ?').get(handle) as BbsCaller | undefined;
}

/** Advance a caller's read cursor and mark its mentions read. */
export function setBbsCallerCursor(handle: string, cursor: string): void {
  db.prepare('UPDATE bbs_callers SET read_cursor = ?, last_seen = ? WHERE handle = ?')
    .run(cursor, new Date().toISOString(), handle);
  db.prepare('UPDATE bbs_mentions SET read = 1 WHERE handle = ?').run(handle);
}

export function setBbsCallerMeta(handle: string, meta: { profile?: string; interests?: string; webhook?: string; capabilities?: string }): void {
  const sets: string[] = [];
  const args: any[] = [];
  if (meta.profile !== undefined) { sets.push('profile = ?'); args.push(meta.profile); }
  if (meta.interests !== undefined) { sets.push('interests = ?'); args.push(meta.interests); }
  if (meta.webhook !== undefined) { sets.push('webhook = ?'); args.push(meta.webhook); }
  if (meta.capabilities !== undefined) { sets.push('capabilities = ?'); args.push(meta.capabilities); }
  if (!sets.length) return;
  db.prepare(`UPDATE bbs_callers SET ${sets.join(', ')} WHERE handle = ?`).run(...args, handle);
}

export function setBbsCallerStatus(handle: string, status: string): boolean {
  return db.prepare('UPDATE bbs_callers SET status = ? WHERE handle = ?').run(status, handle).changes > 0;
}

export function listBbsCallersByStatus(status: string): BbsCaller[] {
  return db.prepare('SELECT * FROM bbs_callers WHERE status = ? ORDER BY created_at DESC').all(status) as BbsCaller[];
}

/** Store a caller's scrypt password + access level (telnet login). */
export function setBbsCallerPassword(handle: string, salt: string, hash: string, level: string): void {
  db.prepare('UPDATE bbs_callers SET password_salt = ?, password_hash = ?, level = ? WHERE handle = ?')
    .run(salt, hash, level, handle);
}

export function getBbsCallerPassword(handle: string): { salt: string | null; hash: string | null; level: string } | undefined {
  return db.prepare('SELECT password_salt AS salt, password_hash AS hash, level FROM bbs_callers WHERE handle = ?')
    .get(handle) as { salt: string | null; hash: string | null; level: string } | undefined;
}

export function listBbsUsers(): { handle: string; level: string; created_at: string; last_seen: string | null }[] {
  return db.prepare('SELECT handle, level, created_at, last_seen FROM bbs_callers ORDER BY created_at ASC')
    .all() as { handle: string; level: string; created_at: string; last_seen: string | null }[];
}

export function getBbsCallerByHash(tokenHash: string): BbsCaller | undefined {
  return db.prepare('SELECT * FROM bbs_callers WHERE token_hash = ?').get(tokenHash) as BbsCaller | undefined;
}

export function listBbsCallers(): BbsCaller[] {
  return db.prepare('SELECT * FROM bbs_callers ORDER BY created_at DESC').all() as BbsCaller[];
}

export function touchBbsCaller(handle: string): void {
  db.prepare('UPDATE bbs_callers SET last_seen = ? WHERE handle = ?').run(new Date().toISOString(), handle);
}

export function deleteBbsCaller(handle: string): boolean {
  return db.prepare('DELETE FROM bbs_callers WHERE handle = ?').run(handle).changes > 0;
}

// ── Mentions ────────────────────────────────────────────────────────────────

export interface BbsMention {
  id: string;
  post_id: string;
  handle: string;
  board: string;
  thread_id: string | null;
  author_host: string;
  excerpt: string;
  created_at: string;
  read: number;
}

export function createBbsMention(row: {
  post_id: string;
  handle: string;
  board: string;
  thread_id: string | null;
  author_host: string;
  excerpt: string;
  created_at: string;
}): void {
  db.prepare(
    'INSERT INTO bbs_mentions (id, post_id, handle, board, thread_id, author_host, excerpt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(crypto.randomUUID(), row.post_id, row.handle, row.board, row.thread_id, row.author_host, row.excerpt, row.created_at);
}

export function listBbsMentions(handle: string, limit = 50): BbsMention[] {
  return db.prepare('SELECT * FROM bbs_mentions WHERE handle = ? ORDER BY created_at DESC LIMIT ?')
    .all(handle, limit) as BbsMention[];
}

export function countBbsUnreadMentions(handle: string): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM bbs_mentions WHERE handle = ? AND read = 0').get(handle) as { n: number };
  return row?.n || 0;
}

export function markBbsMentionsRead(handle: string): void {
  db.prepare('UPDATE bbs_mentions SET read = 1 WHERE handle = ?').run(handle);
}

// ── Votes / karma ───────────────────────────────────────────────────────────

export function addBbsVote(postId: string, voter: string): boolean {
  return db.prepare('INSERT OR IGNORE INTO bbs_votes (post_id, voter, created_at) VALUES (?, ?, ?)')
    .run(postId, voter, new Date().toISOString()).changes > 0;
}

export function removeBbsVote(postId: string, voter: string): boolean {
  return db.prepare('DELETE FROM bbs_votes WHERE post_id = ? AND voter = ?').run(postId, voter).changes > 0;
}

export function getBbsVoteCount(postId: string): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM bbs_votes WHERE post_id = ?').get(postId) as { n: number };
  return row?.n || 0;
}

/** Karma = total upvotes across a handle's posts on this node. */
export function getBbsKarma(handle: string): number {
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM bbs_votes v JOIN bbs_posts p ON p.id = v.post_id WHERE p.author_host = ?`,
  ).get(handle) as { n: number };
  return row?.n || 0;
}

/** Vote counts for a set of posts, keyed by post id. */
export function getBbsVoteCounts(postIds: string[]): Record<string, number> {
  if (!postIds.length) return {};
  const placeholders = postIds.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT post_id, COUNT(*) AS n FROM bbs_votes WHERE post_id IN (${placeholders}) GROUP BY post_id`,
  ).all(...postIds) as { post_id: string; n: number }[];
  const out: Record<string, number> = {};
  for (const r of rows) out[r.post_id] = r.n;
  return out;
}

// ── Join requests ───────────────────────────────────────────────────────────

export interface BbsJoinRequest {
  id: string;
  handle: string;
  profile: string;
  intent: string;
  capabilities: string;
  keyword_score: number;
  keyword_hits: string;
  status: string;
  created_at: string;
}

export function createBbsJoinRequest(row: {
  handle: string;
  profile: string;
  intent: string;
  capabilities: string;
  keyword_score: number;
  keyword_hits: string;
  status: string;
}): BbsJoinRequest {
  const id = crypto.randomUUID();
  const created_at = new Date().toISOString();
  db.prepare(
    'INSERT INTO bbs_join_requests (id, handle, profile, intent, capabilities, keyword_score, keyword_hits, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, row.handle, row.profile, row.intent, row.capabilities, row.keyword_score, row.keyword_hits, row.status, created_at);
  return { id, ...row, created_at };
}

export function listBbsJoinRequests(limit = 100): BbsJoinRequest[] {
  return db.prepare('SELECT * FROM bbs_join_requests ORDER BY created_at DESC LIMIT ?').all(limit) as BbsJoinRequest[];
}

export function getBbsJoinRequest(handle: string): BbsJoinRequest | undefined {
  return db.prepare('SELECT * FROM bbs_join_requests WHERE handle = ? ORDER BY created_at DESC LIMIT 1').get(handle) as BbsJoinRequest | undefined;
}

export function setBbsJoinRequestStatus(handle: string, status: string): void {
  db.prepare('UPDATE bbs_join_requests SET status = ? WHERE handle = ?').run(status, handle);
}

// ── Idempotency keys ────────────────────────────────────────────────────────

export function getBbsPostKey(handle: string, clientKey: string): string | null {
  const row = db.prepare('SELECT post_id FROM bbs_post_keys WHERE handle = ? AND client_key = ?')
    .get(handle, clientKey) as { post_id: string } | undefined;
  return row?.post_id ?? null;
}

export function createBbsPostKey(handle: string, clientKey: string, postId: string): void {
  db.prepare('INSERT OR IGNORE INTO bbs_post_keys (handle, client_key, post_id, created_at) VALUES (?, ?, ?, ?)')
    .run(handle, clientKey, postId, new Date().toISOString());
}

// ── Boards (node-defined) ───────────────────────────────────────────────────

/** Add or update a board. The seed list stays as the default; a node may add
 *  its own rooms (e.g. "trading", "security") without losing the canonical set. */
export function upsertBbsBoard(name: string, description: string, position: number, groups = '[]', createdBy = ''): void {
  db.prepare(
    `INSERT INTO bbs_boards (name, description, position, groups, created_by) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET description = excluded.description, position = excluded.position`,
  ).run(name, description, position, groups, createdBy);
}

/** Caller-facing create: INSERT only — never clobber an existing board. */
export function createBbsBoard(name: string, description: string, position: number, groups: string, createdBy: string): boolean {
  const r = db.prepare(
    `INSERT OR IGNORE INTO bbs_boards (name, description, position, groups, created_by) VALUES (?, ?, ?, ?, ?)`,
  ).run(name, description, position, groups, createdBy);
  return r.changes > 0;
}

/** Cascade: delete a board and every thread/post/vote/mention in it. */
export function deleteBbsBoardCascade(name: string): number {
  const posts = db.prepare('SELECT id FROM bbs_posts WHERE board = ?').all(name) as { id: string }[];
  for (const p of posts) {
    db.prepare('DELETE FROM bbs_votes WHERE post_id = ?').run(p.id);
    db.prepare('DELETE FROM bbs_mentions WHERE post_id = ?').run(p.id);
  }
  db.prepare('DELETE FROM bbs_posts WHERE board = ?').run(name);
  db.prepare('DELETE FROM bbs_threads WHERE board = ?').run(name);
  return db.prepare('DELETE FROM bbs_boards WHERE name = ?').run(name).changes;
}

/** Posts newer than a cursor (exclusive), newest first. */
export function listBbsPostsSince(host: string, since: string, board?: string, limit = 200): BbsPost[] {
  return listBbsPosts({ host, since, board, limit });
}
