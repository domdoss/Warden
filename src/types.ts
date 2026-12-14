export interface AdditionalMount {
  hostPath: string; // Absolute path on host (supports ~ for home)
  containerPath?: string; // Optional — defaults to basename of hostPath. Mounted at /workspace/extra/{value}
  readonly?: boolean; // Default: true for safety
}

/**
 * Mount Allowlist - Security configuration for additional mounts
 * This file should be stored at ~/.config/dockbox/mount-allowlist.json
 * and is NOT mounted into any container, making it tamper-proof from agents.
 */
export interface MountAllowlist {
  // Directories that can be mounted into containers
  allowedRoots: AllowedRoot[];
  // Glob patterns for paths that should never be mounted (e.g., ".ssh", ".gnupg")
  blockedPatterns: string[];
  // If true, non-main groups can only mount read-only regardless of config
  nonMainReadOnly: boolean;
}

export interface AllowedRoot {
  // Absolute path or ~ for home (e.g., "~/projects", "/var/repos")
  path: string;
  // Whether read-write mounts are allowed under this root
  allowReadWrite: boolean;
  // Optional description for documentation
  description?: string;
}

export interface ContainerConfig {
  additionalMounts?: AdditionalMount[];
  timeout?: number; // Default: 300000 (5 minutes)
}

// The single chat key for the owner. All messages, tasks, and chats use this JID
// in the single-user Warden architecture.
export const OWNER_JID = 'owner@local';

export interface AgentInput {
  prompt: string;
  /** Max tokens one model reply may generate (settings: local:max_output_tokens). Blank = the runner's default. */
  maxOutputTokens?: string;
  model?: string;             // Atlas — the chat seat's model
  vulkanModel?: string;    // Vulkan (coding) model
  supervisorModel?: string; // Supervisor (completion-verdict) model; blank = inherit Atlas
  supervisorEnabled?: boolean; // Supervisor completion verdict on/off (default true)
  // Per-agent models — every agent has its own concrete model selected from the
  // Agents-panel dropdown (no blank, no runtime fallback). The host resolves each
  // from its router_state key; the agent-runner uses it directly and errors if empty.
  irisModel?: string;
  artemisModel?: string;
  sentryModel?: string;
  drivingForce?: string;        // seat preamble preset id (data/driving-forces/)
  contextClearAt?: string;      // ISO timestamp; seat history before this is dropped
  councilSkepticModel?: string;     // Council Skeptic seat model (optional, falls back to model)
  councilPragmatistModel?: string;   // Council Pragmatist seat model
  councilSynthesistModel?: string;  // Council Synthesist seat model
  sessionId: string;          // single session, constant
  workspaceRoot: string;
  history: NewMessage[];      // recent messages for context
  timeoutMs: number;
  memoryContext?: string;
  /** Base64 images attached to this turn (chat attachments). The seat's model
   *  is a vision model, so the bytes ride with the first user message. */
  images?: string[];
  showThinking?: boolean | string;
  /** Plan mode — read-only planning phase. Mirrors router_state `plan:<jid>`. */
  planMode?: boolean;
  /** Default apps: capability -> 'builtin' | 'mcp:<server>'. An MCP server named here replaces that capability's built-in tools. */
  defaultApps?: Record<string, string>;
  /** The agent's own name as set for the dash — spoken in the seat's own prompt. */
  assistantName?: string;
  /** Tools exempt from relevance ranking. */
  pinnedTools?: string[];
  verbose?: boolean;
  /** Autonomous background turn (e.g. the BotNet sweep): processed normally, but
   *  its prompt and output must NOT persist into the seat's live conversation —
   *  the runner rolls it back out of `messages` when the turn ends. */
  sideTurn?: boolean;
}

export interface AgentOutput {
  text: string;
  exitCode: number;
  durationMs: number;
  error?: string;
  userStopped?: boolean;
}

export interface NewMessage {
  id: string;
  chat_jid: string;
  sender: string;
  sender_name: string;
  content: string;
  timestamp: string;
  is_from_me?: boolean;
  is_bot_message?: boolean;
  idea?: string;
  /** File attachment (JSON string: {"name":..., "path":...}) carried on a chat message. */
  attachment?: string;
  /** Source channel that delivered this message: 'telegram' | 'whatsapp' | 'slack' | 'web'. */
  channel?: string;
}

export interface ScheduledTask {
  id: string;
  /** Legacy multi-group column, dropped in the single-user schema. Kept optional for rows/objects that still carry it. */
  group_folder?: string;
  chat_jid: string;
  prompt: string;
  schedule_type: 'cron' | 'interval' | 'once';
  schedule_value: string;
  context_mode: 'group' | 'isolated';
  /** How a scheduled task fires: 'automation' (call to action — injected into
   *  the bot's inbound flow and executed, like heartbeat) or 'alarm' (a
   *  notification posted to the user; never executed). Default: automation. */
  kind: 'automation' | 'alarm';
  next_run: string | null;
  last_run: string | null;
  last_result: string | null;
  status: 'active' | 'paused' | 'completed';
  created_at: string;
}

export interface TaskRunLog {
  task_id: string;
  run_at: string;
  duration_ms: number;
  // started  — the fire began (proves a run was attempted)
  // success  — the fire did what it was supposed to do
  // error    — the fire threw; `error` says why
  // missed   — expected to fire and did not (absence inventory)
  status: 'started' | 'success' | 'error' | 'missed';
  result: string | null;
  error: string | null;
}

// --- Channel abstraction ---

export interface Channel {
  name: string;
  sendMessage(jid: string, text: string, senderName?: string): Promise<void>;
  onMessage(cb: OnInboundMessage): void;
  // Optional methods retained by channel implementations that support them.
  // Callers must guard with `if (channel.ownsJid)` / optional chaining.
  ownsJid?(jid: string): boolean;
  isConnected?(): boolean;
  disconnect?(): Promise<void>;
  connect?(): Promise<void>;
  setTyping?(jid: string, isTyping: boolean): Promise<void>;
  syncGroupMetadata?(force?: boolean): Promise<void>;
}

// Callback type that channels use to deliver inbound messages
export type OnInboundMessage = (chatJid: string, message: NewMessage) => void;

// Callback for chat metadata discovery.
// name is optional — channels that deliver names inline (Telegram) pass it here;
// channels that sync names separately (via syncGroups) omit it.
export type OnChatMetadata = (
  chatJid: string,
  timestamp: string,
  name?: string,
  channel?: string,
  isGroup?: boolean,
) => void;
