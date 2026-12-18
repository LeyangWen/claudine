export type ConversationCategory = 'bug' | 'improvement' | 'report' | 'task';
export type ConversationProvider = 'claude' | 'codex';

/** A card's star. The star button cycles none -> starred -> paused -> almost-done -> none. */
export type StarMark = 'starred' | 'paused' | 'almost-done';

export type ConversationStatus = 'todo' | 'needs-input' | 'in-progress' | 'in-review' | 'parked' | 'done' | 'cancelled' | 'archived';

export interface Agent {
  id: string;
  name: string;
  avatar: string;
  isActive: boolean;
}

export type SidechainStepStatus = 'running' | 'completed' | 'failed' | 'idle';

export interface SidechainStep {
  status: SidechainStepStatus;
  toolName?: string;
}

export interface Conversation {
  id: string;
  /** Agent product that owns this session. Older saved entries default to Claude. */
  provider?: ConversationProvider;
  title: string;
  description: string;
  category: ConversationCategory;
  status: ConversationStatus;
  /** Status before the conversation entered in-progress (for restoring on completion). */
  previousStatus?: ConversationStatus;
  lastMessage: string;
  agents: Agent[];
  gitBranch?: string;
  hasError: boolean;
  errorMessage?: string;
  isInterrupted: boolean;
  hasQuestion: boolean;
  isRateLimited: boolean;
  /** Human-readable reset display, e.g. "10am (Europe/Zurich)". */
  rateLimitResetDisplay?: string;
  /** Absolute ISO datetime when the rate limit lifts. */
  rateLimitResetTime?: string;
  icon?: string;
  sidechainSteps?: SidechainStep[];
  referencedImage?: string;
  /** Background tasks (Bash, async agents, Monitor) launched and not yet reported finished. */
  backgroundTasks?: number;
  originalTitle?: string;
  originalDescription?: string;
  /** Starred, paused or marked almost done by the user. Persisted in starred.json, shared by all windows. */
  star?: StarMark;
  /** Title Claude Code gave the session when it was forked ("<parent title> (fork)"). */
  forkTitle?: string;
  /** When the fork was made: its first own record, else the file's creation time. */
  forkedAt?: string;
  /** Id of the conversation this one was forked from, when it is on the board. */
  forkedFrom?: string;
  createdAt: Date;
  /** Status clock: moves (to Done etc.) and the archive timer reset it. */
  updatedAt: Date;
  /** Time of the transcript's last record. Never changed by a move. */
  lastActivityAt?: Date;
  filePath?: string;
  workspacePath?: string;
}

export interface KanbanColumn {
  id: ConversationStatus;
  title: string;
  conversations: Conversation[];
}

export interface BoardState {
  columns: KanbanColumn[];
  lastUpdated: Date;
}

// ── Project manifest (standalone progressive loading) ─────────────

export interface ProjectManifestEntry {
  /** Encoded directory name under ~/.claude/projects/ */
  encodedPath: string;
  /** Decoded workspace path (best-effort) */
  decodedPath?: string;
  /** Display name (last path component) */
  name: string;
  /** Number of .jsonl files found (fast count, no parsing) */
  fileCount: number;
  /** Whether this project is enabled for loading */
  enabled: boolean;
  /** Whether this was auto-excluded (temp dir) */
  autoExcluded: boolean;
  /** Reason for auto-exclusion, if any */
  excludeReason?: string;
}

export type IndexingPhase = 'idle' | 'discovery' | 'scanning' | 'complete';

// Messages between extension and webview
export type ExtensionToWebviewMessage =
  | { type: 'updateConversations'; conversations: Conversation[] }
  | { type: 'updateSettings'; settings: ClaudineSettings }
  | { type: 'updateLocale'; strings: Record<string, string> }
  | { type: 'conversationUpdated'; conversation: Conversation }
  | { type: 'removeConversations'; ids: string[] }
  | { type: 'focusedConversation'; conversationId: string | null }
  | { type: 'searchResults'; query: string; ids: string[] }
  | { type: 'draftsLoaded'; drafts: Array<{ id: string; title: string }> }
  | { type: 'apiTestResult'; success: boolean; error?: string }
  | { type: 'error'; message: string }
  | { type: 'toolbarAction'; action: ToolbarAction }
  | { type: 'indexingProgress'; phase: IndexingPhase; totalProjects: number; scannedProjects: number; totalFiles: number; scannedFiles: number; currentProject?: string }
  | { type: 'projectDiscovered'; projects: ProjectManifestEntry[] }
  | { type: 'projectConversationsLoaded'; projectPath: string; conversations: Conversation[] };

export type OpenConversationTarget = 'terminal' | 'vscode';

export type WebviewToExtensionMessage =
  | { type: 'sendPrompt'; conversationId: string; prompt: string }
  | { type: 'openConversation'; conversationId: string }
  | { type: 'openConversationAs'; conversationId: string; target: OpenConversationTarget }
  | { type: 'openGitBranch'; conversationId: string; branch?: string }
  | { type: 'cycleStar'; conversationId: string }
  // interrupt: false moves a running session to done/cancelled without stopping it.
  | { type: 'moveConversation'; conversationId: string; newStatus: ConversationStatus; interrupt?: boolean }
  | { type: 'refreshConversations' }
  | { type: 'toggleSummarization' }
  | { type: 'updateSetting'; key: string; value: unknown }
  | { type: 'regenerateIcons' }
  | { type: 'search'; query: string }
  | { type: 'quickIdea'; prompt: string }
  | { type: 'saveDrafts'; drafts: Array<{ id: string; title: string }> }
  | { type: 'closeEmptyClaudeTabs' }
  | { type: 'setupAgentIntegration' }
  | { type: 'testApiConnection' }
  | { type: 'toggleAutoRestart' }
  | { type: 'setProjectEnabled'; projectPath: string; enabled: boolean }
  | { type: 'setAllProjectsEnabled'; enabled: boolean }
  | { type: 'ready' };

export type ToolbarAction = 'toggleSearch' | 'toggleFilter' | 'toggleCompactView' | 'toggleExpandAll' | 'toggleArchive' | 'zoomIn' | 'zoomOut' | 'zoomReset' | 'toggleSettingsPanel' | 'toggleAbout';

export interface ClaudineSettings {
  imageGenerationApi: 'openai' | 'stability' | 'none';
  claudeCodePath: string;
  enableSummarization: boolean;
  hasApiKey: boolean;
  toolbarLocation: 'sidebar' | 'titlebar';
  autoRestartAfterRateLimit: boolean;
  showTaskIcon: boolean;
  showTaskDescription: boolean;
  showTaskLatest: boolean;
  showTaskGitBranch: boolean;
}

// Claude Code data structures (based on actual file format)
// Each line in a JSONL conversation file is one of these:
export interface ClaudeCodeJsonlEntry {
  type: 'user' | 'assistant' | 'file-history-snapshot' | 'queue-operation' | 'attachment' | 'ai-title' | 'custom-title';
  uuid: string;
  timestamp: string; // ISO 8601
  sessionId: string;
  parentUuid: string | null;
  isSidechain: boolean;
  userType?: string;
  cwd?: string;
  version?: string;
  gitBranch?: string;
  slug?: string;
  requestId?: string;
  permissionMode?: string;
  message?: ClaudeCodeApiMessage;
  // tool execution result (entry-level, separate from message.content).
  // Background launches carry an id: backgroundTaskId (Bash), agentId with
  // status 'async_launched' (Agent), taskId + timeoutMs (Monitor); TaskStop
  // echoes the task_id it stopped.
  toolUseResult?: {
    interrupted?: boolean;
    stdout?: string;
    stderr?: string;
    backgroundTaskId?: string;
    status?: string;
    agentId?: string;
    taskId?: string;
    timeoutMs?: number;
    task_id?: string;
  };
  // file-history-snapshot fields
  snapshot?: unknown;
  // queue-operation fields (content holds the queued prompt, e.g. a task-notification)
  operation?: string;
  content?: string;
  // attachment fields (a queued_command attachment carries the same prompt)
  attachment?: { type?: string; prompt?: string };
  // session title records: ai-title is generated, custom-title is set by the
  // user (and is what a forked session carries). Both are appended repeatedly.
  aiTitle?: string;
  customTitle?: string;
}

export interface ClaudeCodeApiMessage {
  role: 'user' | 'assistant';
  /** Blocks, or a plain string (slash commands, task notifications). */
  content: ClaudeCodeContent[] | string;
  model?: string;
  id?: string;
  type?: string;
  stop_reason?: string | null;
  usage?: Record<string, unknown>;
}

export interface ClaudeCodeContent {
  type: 'text' | 'tool_use' | 'tool_result' | 'thinking';
  text?: string;
  thinking?: string;
  name?: string;
  id?: string;
  input?: Record<string, unknown>;
  content?: string | ClaudeCodeContent[];
  tool_use_id?: string;
}

// Parsed message (simplified for our use)
export interface ParsedMessage {
  role: 'user' | 'assistant';
  textContent: string;
  toolUses: Array<{ name: string; input: Record<string, unknown> }>;
  timestamp: string;
  gitBranch?: string;
  hasError: boolean;
  isInterrupted: boolean;
  hasQuestion: boolean;
  isRateLimited: boolean;
  /** Human-readable reset display, e.g. "10am (Europe/Zurich)". */
  rateLimitResetDisplay?: string;
  /** Absolute ISO datetime when the rate limit lifts. */
  rateLimitResetTime?: string;
  /** API stop_reason of an assistant record ('end_turn', 'tool_use', ...). */
  stopReason?: string;
  /** Part of a local slash command (e.g. /model), which never starts a turn. */
  localCommand?: 'caveat' | 'invocation' | 'output';
}

export interface ClaudeCodeSession {
  id: string;
  projectPath: string;
  messages: ParsedMessage[];
  createdAt: string;
  updatedAt: string;
}

// Agent command interface (for external Claude Code agents)
export type AgentCommandType = 'move' | 'update' | 'set-category';

export interface AgentCommand {
  id: string;
  command: AgentCommandType;
  task: string;
  status?: ConversationStatus;
  title?: string;
  description?: string;
  category?: ConversationCategory;
  timestamp: string;
}

export interface AgentCommandResult {
  commandId: string;
  success: boolean;
  error?: string;
  timestamp: string;
}
