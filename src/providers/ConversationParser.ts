import * as path from 'path';
import * as fsp from 'fs/promises';
import { CategoryClassifier } from '../services/CategoryClassifier';
import { LineageFacts, isForkTitle } from '../services/ForkLineage';
import {
  Conversation,
  ConversationStatus,
  Agent,
  ParsedMessage,
  ClaudeCodeJsonlEntry,
  ClaudeCodeContent,
  SidechainStep
} from '../types';
import {
  MAX_TITLE_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_LAST_MESSAGE_LENGTH,
  MAX_MARKUP_STRIP_LENGTH,
  RECENTLY_ACTIVE_WINDOW_MS,
  BACKGROUND_TASK_SILENCE_MS,
  MAX_PARSE_CACHE_ENTRIES,
  RATE_LIMIT_PATTERN
} from '../constants';

/** Maximum number of sidechain activity steps to retain (ring buffer). */
const MAX_SIDECHAIN_STEPS = 3;

/** Cached intermediate state for incremental parsing. */
interface ParseCache {
  byteOffset: number;
  messages: ParsedMessage[];
  sidechainSteps: SidechainStep[];
  firstTimestamp: string | undefined;
  lastTimestamp: string | undefined;
  gitBranch: string | undefined;
  /** Latest user-set session title (custom-title). Outranks aiTitle (BUG7). */
  customTitle?: string;
  /** Latest generated session title (ai-title). */
  aiTitle?: string;
  /** BUG6: background tasks launched but not yet reported finished. */
  backgroundTasks: Set<string>;
  /** Lineage (ForkLineage): a fork's first custom-title is "<parent title> (fork)". */
  sawCustomTitle: boolean;
  forkTitle?: string;
  forkPoint?: string;
  firstOwnId?: string;
  forkedAt?: string;
  /** File creation time: when the fork was made, for a fork with no records of its own yet. */
  fileBornAt?: string;
  lastAssistantId?: string;
  titles: Set<string>;
  messageIds: Set<string>;
}

export class ConversationParser {
  private _classifier: CategoryClassifier;
  private _cache = new Map<string, ParseCache>();

  constructor() {
    this._classifier = new CategoryClassifier();
  }

  /** Number of files currently held in the incremental parse cache. */
  public get cacheSize(): number {
    return this._cache.size;
  }

  /** Lineage facts of a parsed file, while it is in the parse cache. */
  public lineageFacts(filePath: string): LineageFacts | undefined {
    const cached = this._cache.get(filePath);
    if (!cached) return undefined;
    return {
      forkTitle: cached.forkTitle,
      forkPoint: cached.forkPoint,
      firstOwnId: cached.firstOwnId,
      forkedAt: this.forkTime(cached),
      titles: cached.titles,
      messageIds: cached.messageIds,
    };
  }

  /** When the fork was made: its first own record, else the file's creation time. */
  private forkTime(cache: ParseCache): string | undefined {
    return cache.forkTitle ? cache.forkedAt ?? cache.fileBornAt : undefined;
  }

  private forkFields(cache: ParseCache): { forkTitle?: string; forkedAt?: string } {
    return { forkTitle: cache.forkTitle, forkedAt: this.forkTime(cache) };
  }

  /** Clear the parse cache for a specific file (e.g. on deletion). */
  public clearCache(filePath: string) {
    this._cache.delete(filePath);
  }

  /** Promote a key to most-recently-used and evict the oldest if over limit. */
  private touchCache(key: string, value: ParseCache) {
    this._cache.delete(key);
    this._cache.set(key, value);
    if (this._cache.size > MAX_PARSE_CACHE_ENTRIES) {
      // Map iterates in insertion order — first key is the oldest
      const oldest = this._cache.keys().next().value;
      if (oldest !== undefined) {
        this._cache.delete(oldest);
      }
    }
  }

  public async parseFile(filePath: string): Promise<Conversation | null> {
    try {
      if (!filePath.endsWith('.jsonl')) return null;

      const cached = this._cache.get(filePath);
      let fileSize: number;
      let birthtimeMs: number | undefined;
      try {
        const stats = await fsp.stat(filePath);
        fileSize = stats.size;
        birthtimeMs = stats.birthtimeMs;
      } catch {
        return null;
      }
      if (fileSize === 0) return null;

      // If the file shrank (e.g. was rewritten), invalidate the cache
      if (cached && cached.byteOffset > fileSize) {
        this._cache.delete(filePath);
        return this.parseFile(filePath);
      }

      // Incremental: read only from where we left off
      if (cached && cached.byteOffset === fileSize) {
        // No new data — promote in LRU and rebuild from cached messages
        this.touchCache(filePath, cached);
        if (cached.messages.length === 0) return null;
        return await this.buildConversation(filePath, cached.messages, cached.firstTimestamp, cached.lastTimestamp, cached.gitBranch, cached.sidechainSteps, cached.customTitle || cached.aiTitle, this.pendingBackgroundTasks(cached), this.forkFields(cached));
      }

      if (cached && cached.byteOffset < fileSize) {
        const result = await this.parseIncremental(filePath, cached, fileSize);
        this.touchCache(filePath, cached);
        return result;
      }

      // First read: full parse
      return await this.parseFullFile(filePath, fileSize, birthtimeMs);
    } catch (error) {
      console.error(`Claudine: Error parsing file ${filePath}:`, error);
      return null;
    }
  }

  private async parseFullFile(filePath: string, fileSize: number, birthtimeMs?: number): Promise<Conversation | null> {
    const content = await fsp.readFile(filePath, 'utf-8');
    if (!content.trim()) return null;

    const cache: ParseCache = {
      byteOffset: fileSize,
      messages: [],
      sidechainSteps: [],
      firstTimestamp: undefined,
      lastTimestamp: undefined,
      gitBranch: undefined,
      backgroundTasks: new Set(),
      sawCustomTitle: false,
      fileBornAt: birthtimeMs && birthtimeMs > 0 ? new Date(birthtimeMs).toISOString() : undefined,
      titles: new Set(),
      messageIds: new Set(),
    };

    this.parseLines(content, cache);
    this.touchCache(filePath, cache);

    if (cache.messages.length === 0) return null;
    return await this.buildConversation(filePath, cache.messages, cache.firstTimestamp, cache.lastTimestamp, cache.gitBranch, cache.sidechainSteps, cache.customTitle || cache.aiTitle, this.pendingBackgroundTasks(cache), this.forkFields(cache));
  }

  private async parseIncremental(filePath: string, cached: ParseCache, fileSize: number): Promise<Conversation | null> {
    // Read only the new bytes appended since last parse
    const handle = await fsp.open(filePath, 'r');
    try {
      const newSize = fileSize - cached.byteOffset;
      const buffer = Buffer.alloc(newSize);
      await handle.read(buffer, 0, newSize, cached.byteOffset);
      const newContent = buffer.toString('utf-8');

      this.parseLines(newContent, cached);
      cached.byteOffset = fileSize;
    } finally {
      await handle.close();
    }

    if (cached.messages.length === 0) return null;
    return await this.buildConversation(filePath, cached.messages, cached.firstTimestamp, cached.lastTimestamp, cached.gitBranch, cached.sidechainSteps, cached.customTitle || cached.aiTitle, this.pendingBackgroundTasks(cached), this.forkFields(cached));
  }

  /** Parse raw JSONL lines and accumulate results into the cache. */
  private parseLines(content: string, cache: ParseCache) {
    const lines = content.split('\n');

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const entry: ClaudeCodeJsonlEntry = JSON.parse(trimmed);

        if (entry.timestamp) {
          if (!cache.firstTimestamp) cache.firstTimestamp = entry.timestamp;
          cache.lastTimestamp = entry.timestamp;
          if (cache.forkTitle && !cache.forkedAt) cache.forkedAt = entry.timestamp;
        }

        if (entry.gitBranch && entry.gitBranch !== 'HEAD') {
          cache.gitBranch = entry.gitBranch;
        }

        // Use the title Claude Code shows for the session: the last record of
        // each kind, user-set over generated. BUG7: every turn re-appends the
        // custom-title and then the stale ai-title, so "last record" is wrong.
        if (entry.type === 'ai-title' || entry.type === 'custom-title') {
          const recorded = entry.type === 'ai-title' ? entry.aiTitle : entry.customTitle;
          if (typeof recorded === 'string' && recorded.trim()) {
            const title = recorded.trim();
            if (entry.type === 'custom-title') {
              // A fork's copied history carries no title records, so its
              // first custom-title sits right after the copy.
              if (!cache.sawCustomTitle && isForkTitle(title)) {
                cache.forkTitle = title;
                cache.forkPoint = cache.lastAssistantId;
              }
              cache.sawCustomTitle = true;
              cache.customTitle = title;
            } else {
              cache.aiTitle = title;
            }
            cache.titles.add(title);
          }
          continue;
        }

        this.trackBackgroundTasks(entry, cache);

        if ((entry.type !== 'user' && entry.type !== 'assistant') || !entry.message) {
          continue;
        }

        // BUG1: Skip sidechain entries from main message list — they are branched
        // sub-conversations. But collect their status as activity dots.
        if (entry.isSidechain) {
          this.collectSidechainStep(entry, cache);
          continue;
        }

        // A fork keeps the API message ids of what it copied.
        if (entry.type === 'assistant' && entry.message.id) {
          const id = entry.message.id;
          if (cache.forkTitle && !cache.firstOwnId && id !== cache.forkPoint) cache.firstOwnId = id;
          cache.messageIds.add(id);
          cache.lastAssistantId = id;
        }

        const parsed = this.parseMessage(entry);
        if (parsed) {
          cache.messages.push(parsed);
        }
      } catch {
        // Skip malformed lines
      }
    }
  }

  /**
   * BUG6: keep the set of background tasks this session launched and has not
   * heard back from. A launch is a tool result whose toolUseResult carries the
   * task's id; the end is a <task-notification> with a <status> for that id.
   * Claude Code writes the notification as a user record when it wakes an idle
   * session, but as queue-operation + attachment records when it arrives
   * mid-turn, so all three are read. Monitor events carry no <status> and do
   * not end the task. TaskStop echoes the id it stopped.
   */
  private trackBackgroundTasks(entry: ClaudeCodeJsonlEntry, cache: ParseCache) {
    if (entry.isSidechain) return;

    const result = entry.type === 'user' ? entry.toolUseResult : undefined;
    if (result && typeof result === 'object') {
      const launched = result.backgroundTaskId
        ?? (result.status === 'async_launched' ? result.agentId : undefined)
        ?? (result.timeoutMs !== undefined ? result.taskId : undefined);
      if (typeof launched === 'string') cache.backgroundTasks.add(launched);
      if (typeof result.task_id === 'string') cache.backgroundTasks.delete(result.task_id);
    }
    if (cache.backgroundTasks.size === 0) return;

    let text: string | undefined;
    if (entry.type === 'queue-operation') {
      text = entry.content;
    } else if (entry.type === 'attachment') {
      text = entry.attachment?.prompt;
    } else if (entry.type === 'user' && entry.message) {
      const content = entry.message.content;
      text = typeof content === 'string'
        ? content
        : (content || []).filter(b => b.type === 'text').map(b => b.text || '').join('\n');
    }
    if (typeof text !== 'string' || !text.includes('<task-notification>')) return;

    for (const notification of text.split('<task-notification>').slice(1)) {
      const id = /<task-id>([^<]+)<\/task-id>/.exec(notification)?.[1];
      if (id && /<status>[^<]+<\/status>/.test(notification)) {
        cache.backgroundTasks.delete(id);
      }
    }
  }

  /** BUG6: tasks still pending, or 0 once the transcript has been silent too long. */
  private pendingBackgroundTasks(cache: ParseCache): number {
    if (cache.backgroundTasks.size === 0 || !cache.lastTimestamp) return 0;
    const silence = Date.now() - new Date(cache.lastTimestamp).getTime();
    return silence < BACKGROUND_TASK_SILENCE_MS ? cache.backgroundTasks.size : 0;
  }

  /** Extract a sidechain activity step from a sidechain JSONL entry. */
  private collectSidechainStep(entry: ClaudeCodeJsonlEntry, cache: ParseCache) {
    if (!entry.message) return;

    const content = Array.isArray(entry.message.content) ? entry.message.content : [];
    const role = entry.message.role;

    // Find the first tool_use or tool_result to determine status
    const toolUse = content.find(b => b.type === 'tool_use' && b.name);
    const toolResult = content.find(b => b.type === 'tool_result');
    const toolName = toolUse?.name;

    let step: SidechainStep;

    if (role === 'assistant' && toolUse) {
      // Assistant dispatching a tool → running
      step = { status: 'running', toolName };
    } else if (role === 'user' && toolResult) {
      // Tool result returned — check for error
      const isError = (toolResult as { is_error?: boolean }).is_error === true;
      const resultText = typeof toolResult.content === 'string' ? toolResult.content : '';
      const hasErrorPattern = isError || /error|exit code [1-9]/i.test(resultText);
      step = { status: hasErrorPattern ? 'failed' : 'completed', toolName };
    } else if (role === 'assistant' && content.some(b => b.type === 'text' && b.text)) {
      // Assistant text response (no tool_use) → completed
      step = { status: 'completed' };
    } else {
      return; // Not informative enough to show
    }

    cache.sidechainSteps.push(step);
    // Keep only the last N steps
    if (cache.sidechainSteps.length > MAX_SIDECHAIN_STEPS) {
      cache.sidechainSteps.splice(0, cache.sidechainSteps.length - MAX_SIDECHAIN_STEPS);
    }
  }

  private parseMessage(entry: ClaudeCodeJsonlEntry): ParsedMessage | null {
    if (!entry.message) return null;

    const role = entry.message.role;
    if (role !== 'user' && role !== 'assistant') return null;

    const rawContent = entry.message.content;
    const contentBlocks: ClaudeCodeContent[] = Array.isArray(rawContent) ? rawContent : [];

    const textParts: string[] = [];
    const toolUses: Array<{ name: string; input: Record<string, unknown> }> = [];
    let hasError = false;
    let isInterrupted = false;
    let hasQuestion = false;
    let isRateLimited = false;
    let rateLimitResetDisplay: string | undefined;
    let rateLimitResetTime: string | undefined;

    for (const block of contentBlocks) {
      if (block.type === 'text' && block.text) {
        textParts.push(block.text);
        // Detect rate limit message in assistant text
        const rlMatch = block.text.match(RATE_LIMIT_PATTERN);
        if (rlMatch) {
          isRateLimited = true;
          const timeStr = rlMatch[1]; // e.g. "10am"
          const tz = rlMatch[2];      // e.g. "Europe/Zurich"
          rateLimitResetDisplay = `${timeStr} (${tz})`;
          rateLimitResetTime = ConversationParser.parseResetTime(timeStr, tz);
        }
      } else if (block.type === 'tool_use' && block.name) {
        toolUses.push({
          name: block.name,
          input: this.trimToolInput(block.name, block.input || {}),
        });
        // AskUserQuestion = interactive question (yes/no/multiple choice)
        if (block.name === 'AskUserQuestion' || block.name === 'ExitPlanMode') {
          hasQuestion = true;
        }
      } else if (block.type === 'tool_result') {
        const resultText = typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content.filter(b => b.type === 'text').map(b => b.text || '').join('\n')
            : '';
        if (/tool interrupted/i.test(resultText)) {
          isInterrupted = true;
        }
        if (/API Error:\s*\d{3}/i.test(resultText)) {
          hasError = true;
        }
        // Also check tool results for rate limit messages
        const rlMatch = resultText.match(RATE_LIMIT_PATTERN);
        if (rlMatch) {
          isRateLimited = true;
          const timeStr = rlMatch[1];
          const tz = rlMatch[2];
          rateLimitResetDisplay = `${timeStr} (${tz})`;
          rateLimitResetTime = ConversationParser.parseResetTime(timeStr, tz);
        }
      }
    }

    // Entry-level toolUseResult.interrupted flag (set by Claude Code runtime)
    if (entry.toolUseResult?.interrupted) {
      isInterrupted = true;
    }

    const textContent = textParts.join('\n');

    return {
      role,
      textContent,
      toolUses,
      timestamp: entry.timestamp,
      gitBranch: entry.gitBranch,
      hasError,
      isInterrupted,
      hasQuestion,
      isRateLimited,
      rateLimitResetDisplay,
      rateLimitResetTime,
      stopReason: entry.message.stop_reason ?? undefined,
      localCommand: role === 'user'
        ? ConversationParser.localCommandPart(typeof rawContent === 'string' ? rawContent : textContent)
        : undefined,
    };
  }

  /** BUG6c: which part of a slash command a user record is, if any. */
  private static localCommandPart(text: string): ParsedMessage['localCommand'] {
    const head = text.trimStart();
    if (head.startsWith('<local-command-caveat>')) return 'caveat';
    if (head.startsWith('<local-command-stdout>') || head.startsWith('<local-command-stderr>')) return 'output';
    if (head.startsWith('<command-name>') || head.startsWith('<command-message>')) return 'invocation';
    return undefined;
  }

  /**
   * BUG6c: drop trailing local slash commands (/model, /usage). They write a
   * caveat, the invocation and its output as user records but never start a
   * turn. A command counts as local once its caveat or its output is there; a
   * prompt-style command (a skill) has neither, so it stays.
   */
  private withoutTrailingLocalCommands(messages: ParsedMessage[]): ParsedMessage[] {
    let end = messages.length;
    for (;;) {
      let start = end;
      while (start > 0 && messages[start - 1].localCommand === 'output') start--;
      const hasOutput = start < end;
      if (start > 0 && messages[start - 1].localCommand === 'invocation') start--;
      if (start > 0 && messages[start - 1].localCommand === 'caveat') start--;
      else if (!hasOutput) break;
      end = start;
    }
    return end === messages.length ? messages : messages.slice(0, end);
  }

  /** Keep only the fields we actually use from tool inputs, discarding large payloads. */
  private trimToolInput(toolName: string, input: Record<string, unknown>): Record<string, unknown> {
    // Task tool: keep subagent_type + description for agent detection
    if (toolName === 'Task') {
      const trimmed: Record<string, unknown> = {};
      if (input.subagent_type) trimmed.subagent_type = input.subagent_type;
      if (input.description) trimmed.description = input.description;
      return trimmed;
    }
    // Read tool: keep file_path for image detection
    if (toolName === 'Read') {
      const trimmed: Record<string, unknown> = {};
      if (input.file_path) trimmed.file_path = input.file_path;
      return trimmed;
    }
    // AskUserQuestion: keep question for display
    if (toolName === 'AskUserQuestion') {
      const trimmed: Record<string, unknown> = {};
      if (input.question) trimmed.question = input.question;
      return trimmed;
    }
    // All other tools: discard inputs entirely
    return {};
  }

  private async buildConversation(
    filePath: string,
    messages: ParsedMessage[],
    firstTimestamp: string | undefined,
    lastTimestamp: string | undefined,
    gitBranch: string | undefined,
    sidechainSteps: SidechainStep[] = [],
    sessionTitle?: string,
    backgroundTasks = 0,
    fork: { forkTitle?: string; forkedAt?: string } = {}
  ): Promise<Conversation | null> {
    const id = this.extractSessionId(filePath);
    const title = sessionTitle || this.extractTitle(messages);
    const description = this.extractDescription(messages);
    const lastMessage = this.extractLastMessage(messages);

    // BUG3: Skip empty/meaningless conversations that have no real content.
    if (title === 'Untitled Conversation' && !description && !lastMessage) {
      return null;
    }

    let status = this.detectStatus(messages);
    // BUG6: a turn that ends while its background tasks still run is not
    // finished work; the task-notification will wake the session again.
    if (status === 'in-review' && backgroundTasks > 0) status = 'in-progress';
    const category = this._classifier.classify(title, description, messages);
    const agents = this.detectAgents(messages);
    const hasError = this.hasRecentError(messages);
    const isInterrupted = this.hasRecentInterruption(messages);
    const hasQuestion = this.hasRecentQuestion(messages);
    const isRateLimited = this.hasRecentRateLimit(messages);
    const rateLimitInfo = isRateLimited ? this.extractRateLimitInfo(messages) : {};

    const createdAt = firstTimestamp ? new Date(firstTimestamp) : new Date();
    const updatedAt = lastTimestamp ? new Date(lastTimestamp) : new Date();

    return {
      id,
      provider: 'claude',
      title,
      description,
      category,
      status,
      lastMessage,
      agents,
      gitBranch: gitBranch || this.detectGitBranchFromMessages(messages),
      hasError,
      errorMessage: hasError ? this.extractErrorMessage(messages) : undefined,
      isInterrupted,
      hasQuestion,
      isRateLimited,
      rateLimitResetDisplay: rateLimitInfo.display,
      rateLimitResetTime: rateLimitInfo.time,
      sidechainSteps: sidechainSteps.length > 0 ? sidechainSteps : undefined,
      referencedImage: this.extractReferencedImage(messages),
      backgroundTasks,
      forkTitle: fork.forkTitle,
      forkedAt: fork.forkedAt,
      createdAt,
      updatedAt,
      lastActivityAt: updatedAt,
      filePath,
      workspacePath: await this.extractWorkspacePath(filePath)
    };
  }

  private extractSessionId(filePath: string): string {
    return path.basename(filePath, '.jsonl');
  }

  private extractTitle(messages: ParsedMessage[]): string {
    const firstUser = messages.find(m => m.role === 'user' && m.textContent.trim());
    if (!firstUser) return 'Untitled Conversation';

    const content = this.stripMarkupTags(firstUser.textContent.trim());
    if (!content) return 'Untitled Conversation';
    const firstLine = content.split('\n')[0];
    return firstLine.length > MAX_TITLE_LENGTH ? firstLine.slice(0, MAX_TITLE_LENGTH - 3) + '...' : firstLine;
  }

  /** Strip XML-like tags and their content (ide_opened_file, system-reminder, etc.) */
  private stripMarkupTags(text: string): string {
    // Limit input length to prevent ReDoS on crafted JSONL data
    const capped = text.length > MAX_MARKUP_STRIP_LENGTH ? text.slice(0, MAX_MARKUP_STRIP_LENGTH) : text;
    return capped.replace(/<[^>]+>[^<]*<\/[^>]+>/g, '').trim();
  }

  private extractDescription(messages: ParsedMessage[]): string {
    const firstAssistant = messages.find(m => m.role === 'assistant' && m.textContent.trim());
    if (!firstAssistant) return '';

    const content = firstAssistant.textContent.trim();
    const firstPara = content.split('\n\n')[0];
    return firstPara.length > MAX_DESCRIPTION_LENGTH ? firstPara.slice(0, MAX_DESCRIPTION_LENGTH - 3) + '...' : firstPara;
  }

  private extractLastMessage(messages: ParsedMessage[]): string {
    const reversed = [...messages].reverse();
    const lastAssistant = reversed.find(m => m.role === 'assistant' && m.textContent.trim());
    if (!lastAssistant) return '';

    const content = lastAssistant.textContent.trim();
    const lines = content.split('\n').filter(l => l.trim());
    const lastLine = lines[lines.length - 1] || '';
    return lastLine.length > MAX_LAST_MESSAGE_LENGTH ? lastLine.slice(0, MAX_LAST_MESSAGE_LENGTH - 3) + '...' : lastLine;
  }

  private detectStatus(allMessages: ParsedMessage[]): ConversationStatus {
    const messages = this.withoutTrailingLocalCommands(allMessages);
    if (messages.length === 0) return 'todo';

    const hasAssistant = messages.some(m => m.role === 'assistant');
    if (!hasAssistant) return 'todo';

    const lastMessage = messages[messages.length - 1];
    const recentMessages = messages.slice(-3);

    if (recentMessages.some(m => m.hasError)) {
      return 'needs-input';
    }

    // Rate-limited conversations are paused — mark as needs-input
    if (recentMessages.some(m => m.isRateLimited)) {
      return 'needs-input';
    }

    const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant');
    if (lastAssistant) {
      const content = lastAssistant.textContent.toLowerCase();

      // Check for tool-based needs-input (AskUserQuestion, permissions)
      if (lastAssistant.toolUses.some(t =>
        t.name === 'AskUserQuestion' ||
        t.name === 'ExitPlanMode'
      )) {
        return 'needs-input';
      }

      // BUG6b: the API says a tool call follows (text or thinking written
      // ahead of its tool_use), so whatever the text says, the turn goes on.
      if (lastMessage === lastAssistant && lastAssistant.stopReason === 'tool_use') {
        return 'in-progress';
      }

      // Check for question / approval patterns (word-bounded to avoid partial
      // matches like "should implement" triggering "should i")
      if (
        /\b(would you like|do you want|shall i|should i\b(?!\w)|please (confirm|approve|review)|which (option|approach) (would|do|should))\b/i.test(content)
      ) {
        // Only treat as needs-input if this is the LAST assistant message and
        // the user hasn't responded yet (i.e. the conversation ended on this).
        if (lastAssistant === lastMessage) {
          return 'needs-input';
        }
      }

      // Check for completion. BUG6b: only when the conversation ended on this
      // message; a prompt sent after a "completed" answer is new work.
      if (
        lastAssistant === lastMessage &&
        /\b(all (done|set|changes)|completed?|finished|i've (made|completed|finished|implemented)|successfully|here's a summary)\b/i.test(content)
      ) {
        return 'in-review';
      }
    }

    // Still actively working
    if (lastMessage.role === 'user') {
      return 'in-progress';
    }

    // Last message from assistant with tool uses — the tool is either currently
    // executing or the session was abandoned. Genuine questions (AskUserQuestion,
    // ExitPlanMode) are already caught above, so a pending tool_use on a recently
    // active session most likely means the tool is still running, not waiting for
    // user permission.
    if (lastMessage.role === 'assistant' && lastMessage.toolUses.length > 0) {
      return 'in-progress';
    }

    return 'in-review';
  }

  private detectAgents(messages: ParsedMessage[]): Agent[] {
    const agents: Agent[] = [];
    const seenTypes = new Set<string>();

    agents.push({
      id: 'claude-main',
      name: 'Claude',
      avatar: '',
      isActive: this.isRecentlyActive(messages)
    });

    for (const message of messages) {
      for (const tool of message.toolUses) {
        if (tool.name === 'Task') {
          const subType = (tool.input as { subagent_type?: string })?.subagent_type;
          const desc = (tool.input as { description?: string })?.description;
          if (subType && !seenTypes.has(subType)) {
            seenTypes.add(subType);
            agents.push({
              id: `agent-${subType}`,
              name: desc || subType,
              avatar: '',
              isActive: false
            });
          }
        }
      }
    }

    return agents;
  }

  /** Only flag errors from the latest message exchange (last user msg onward) */
  private hasRecentError(messages: ParsedMessage[]): boolean {
    // Find the last user message index — everything from there is the latest exchange
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx === -1) return false;
    return messages.slice(lastUserIdx).some(m => m.hasError);
  }

  /** Check if the latest exchange has a tool interruption or stalled session. */
  private hasRecentInterruption(messages: ParsedMessage[]): boolean {
    // Explicit interrupted flag on any recent message
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx !== -1 && messages.slice(lastUserIdx).some(m => m.isInterrupted)) {
      return true;
    }
    const lastMsg = messages[messages.length - 1];
    // User cancelled mid-tool: "Request interrupted by user" / "[interrupted]"
    if (lastMsg.role === 'user' && /interrupted by user|request interrupted|\[interrupted\]/i.test(lastMsg.textContent)) {
      return true;
    }
    // Last message is assistant with tool_use but no user response.
    // If recently active → tool still executing (not interrupted).
    // If stale → session was interrupted/abandoned.
    if (lastMsg.role === 'assistant' && lastMsg.toolUses.length > 0 && !lastMsg.hasQuestion) {
      return !this.isRecentlyActive(messages);
    }
    return false;
  }

  /** Check if the last assistant message asks an explicit question or awaits permission. */
  private hasRecentQuestion(messages: ParsedMessage[]): boolean {
    // If the conversation was interrupted after the question, it's not a pending question
    if (this.hasRecentInterruption(messages)) return false;
    const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant');
    if (!lastAssistant) return false;
    if (lastAssistant.hasQuestion) return true;
    // Note: We no longer treat a pending tool_use on a recently active conversation
    // as a question — it's far more likely the tool is still executing than waiting
    // for permission. Genuine permission prompts use AskUserQuestion which sets
    // hasQuestion = true above.
    return false;
  }

  /** Check if any recent message carries a rate limit notice. */
  private hasRecentRateLimit(messages: ParsedMessage[]): boolean {
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx === -1) return false;
    return messages.slice(lastUserIdx).some(m => m.isRateLimited);
  }

  /** Extract rate limit reset info from the most recent rate-limited message. */
  private extractRateLimitInfo(messages: ParsedMessage[]): { display?: string; time?: string } {
    for (const msg of [...messages].reverse()) {
      if (msg.isRateLimited) {
        return { display: msg.rateLimitResetDisplay, time: msg.rateLimitResetTime };
      }
    }
    return {};
  }

  /**
   * Parse a human-readable reset time (e.g. "10am", "2:30pm") in a given timezone
   * into the next occurrence as an ISO 8601 string.
   */
  public static parseResetTime(timeStr: string, timezone: string): string | undefined {
    try {
      // Parse the time components from strings like "10am", "2:30pm", "10 am"
      const match = timeStr.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
      if (!match) return undefined;

      let hours = parseInt(match[1], 10);
      const minutes = match[2] ? parseInt(match[2], 10) : 0;
      const meridiem = match[3].toLowerCase();

      if (meridiem === 'pm' && hours < 12) hours += 12;
      if (meridiem === 'am' && hours === 12) hours = 0;

      // Get the current time in the target timezone
      const now = new Date();
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false
      });
      const parts = formatter.formatToParts(now);
      const get = (type: string) => parts.find(p => p.type === type)?.value || '0';

      const currentYear = parseInt(get('year'), 10);
      const currentMonth = parseInt(get('month'), 10);
      const currentDay = parseInt(get('day'), 10);
      const currentHour = parseInt(get('hour'), 10);
      const currentMinute = parseInt(get('minute'), 10);

      // Build a date in the target timezone for today at the reset time.
      // If that time has passed already, advance to tomorrow.
      let resetDay = currentDay;
      if (hours < currentHour || (hours === currentHour && minutes <= currentMinute)) {
        resetDay += 1;
      }

      // Construct the date string in the target timezone and convert to UTC
      // Use a temporary Date with the timezone offset to find the real UTC moment
      const tzDate = new Date(
        `${currentYear}-${String(currentMonth).padStart(2, '0')}-${String(resetDay).padStart(2, '0')}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00`
      );
      // Re-interpret through the formatter to get the correct UTC offset
      const utcFormatter = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
      });
      // Find the UTC time that corresponds to the target local time
      // by checking what local time `tzDate` maps to in the target timezone
      const localParts = utcFormatter.formatToParts(tzDate);
      const localHour = parseInt(localParts.find(p => p.type === 'hour')?.value || '0', 10);
      const localMinute = parseInt(localParts.find(p => p.type === 'minute')?.value || '0', 10);
      // Calculate the offset in minutes between what we want and what we got
      const wantedMinutes = hours * 60 + minutes;
      const gotMinutes = localHour * 60 + localMinute;
      const offsetMs = (gotMinutes - wantedMinutes) * 60 * 1000;
      const corrected = new Date(tzDate.getTime() - offsetMs);

      // If the corrected time is in the past, add 24 hours
      if (corrected.getTime() <= now.getTime()) {
        corrected.setTime(corrected.getTime() + 24 * 60 * 60 * 1000);
      }

      return corrected.toISOString();
    } catch {
      return undefined;
    }
  }

  private isRecentlyActive(messages: ParsedMessage[]): boolean {
    const last = messages[messages.length - 1];
    if (!last?.timestamp) return false;
    return (Date.now() - new Date(last.timestamp).getTime()) < RECENTLY_ACTIVE_WINDOW_MS;
  }

  private extractErrorMessage(messages: ParsedMessage[]): string {
    for (const msg of [...messages.slice(-5)].reverse()) {
      if (msg.hasError) {
        // Match "API Error: 500 ..." pattern
        const apiMatch = msg.textContent.match(/API Error:\s*\d{3}\s*(.{0,100})/i);
        if (apiMatch) return `API Error: ${apiMatch[0].slice(0, 100)}`;
        // Fallback: "Tool interrupted"
        return 'Tool interrupted';
      }
    }
    return 'An error occurred';
  }

  private detectGitBranchFromMessages(messages: ParsedMessage[]): string | undefined {
    for (const msg of [...messages].reverse()) {
      if (msg.gitBranch && msg.gitBranch !== 'HEAD') return msg.gitBranch;
    }
    for (const msg of messages) {
      const match = msg.textContent.match(/(?:branch|checkout\s+-b)\s+([a-zA-Z0-9\-_/]+)/i);
      if (match) return match[1];
    }
    return undefined;
  }

  private static readonly IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|svg)$/i;

  /**
   * Find the first image file referenced in the conversation.
   * Checks Read tool calls and user text for @-referenced image paths.
   */
  private extractReferencedImage(messages: ParsedMessage[]): string | undefined {
    // 1. Check Read tool_use inputs for image file paths
    for (const msg of messages) {
      for (const tool of msg.toolUses) {
        if (tool.name === 'Read') {
          const fp = (tool.input as { file_path?: string })?.file_path;
          if (fp && ConversationParser.IMAGE_EXTENSIONS.test(fp)) {
            return fp;
          }
        }
      }
    }

    // 2. Check user text for file paths that look like images
    for (const msg of messages) {
      if (msg.role !== 'user') continue;
      // Match absolute paths or relative paths ending in image extensions
      const match = msg.textContent.match(/(?:^|\s|@)((?:\/|\.\.?\/)[^\s]+\.(png|jpe?g|gif|webp|svg))\b/i);
      if (match) return match[1];
    }

    return undefined;
  }

  /**
   * Extract the workspace path from a conversation file path.
   * The encoded directory name (e.g. `-Users-matthias-Development-ai-stick`) is lossy
   * — dashes in the original path are indistinguishable from separator dashes.
   * Instead of guessing, check the actual filesystem for matching paths.
   */
  private async extractWorkspacePath(filePath: string): Promise<string | undefined> {
    const parts = filePath.split(path.sep);
    const projectsIndex = parts.indexOf('projects');
    if (projectsIndex === -1 || !parts[projectsIndex + 1]) return undefined;

    const encoded = parts[projectsIndex + 1]; // e.g. "-Users-matthias-Development-ai-stick"
    const segments = encoded.split('-').filter(Boolean); // ["Users","matthias","Development","ai","stick"]

    // Greedily rebuild the path by checking which combinations exist on disk
    let current: string = path.sep;
    let i = 0;
    while (i < segments.length) {
      // Try joining progressively more segments with hyphens to handle names like "ai-stick"
      let found = false;
      for (let len = segments.length - i; len >= 1; len--) {
        const candidate = segments.slice(i, i + len).join('-');
        const testPath = path.join(current, candidate);
        if (await this.pathExists(testPath)) {
          current = testPath;
          i += len;
          found = true;
          break;
        }
      }
      if (!found) {
        // Can't resolve — fall back to simple single-segment
        current = path.join(current, segments[i]);
        i++;
      }
    }

    return (await this.pathExists(current)) ? current : undefined;
  }

  private async pathExists(p: string): Promise<boolean> {
    try {
      await fsp.access(p);
      return true;
    } catch {
      return false;
    }
  }
}
