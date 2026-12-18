import * as path from 'path';
import * as fsp from 'fs/promises';
import { CategoryClassifier } from '../services/CategoryClassifier';
import { Conversation, ParsedMessage } from '../types';
import { MAX_DESCRIPTION_LENGTH, MAX_LAST_MESSAGE_LENGTH, MAX_TITLE_LENGTH } from '../constants';

interface CodexEntry {
  timestamp?: string;
  type?: string;
  payload?: {
    id?: string;
    session_id?: string;
    timestamp?: string;
    cwd?: string;
    git?: { branch?: string };
    type?: string;
    role?: string;
    content?: Array<{ type?: string; text?: string }>;
  };
}

/** Parses the append-only JSONL transcript written by the Codex CLI and app. */
export class CodexConversationParser {
  private readonly _classifier = new CategoryClassifier();

  public async parseFile(filePath: string): Promise<Conversation | null> {
    if (!filePath.endsWith('.jsonl')) return null;

    let content: string;
    let birthtimeMs: number | undefined;
    try {
      const stats = await fsp.stat(filePath);
      if (stats.size === 0) return null;
      birthtimeMs = stats.birthtimeMs;
      content = await fsp.readFile(filePath, 'utf8');
    } catch {
      return null;
    }

    let id = path.basename(filePath, '.jsonl').replace(/^rollout-[^-]+-[^-]+-/, '');
    let workspacePath: string | undefined;
    let gitBranch: string | undefined;
    let firstTimestamp: string | undefined;
    let lastTimestamp: string | undefined;
    let turnRunning = false;
    let interrupted = false;
    const messages: ParsedMessage[] = [];

    for (const rawLine of content.split('\n')) {
      if (!rawLine.trim()) continue;
      let entry: CodexEntry;
      try {
        entry = JSON.parse(rawLine) as CodexEntry;
      } catch {
        continue;
      }

      const timestamp = entry.timestamp || entry.payload?.timestamp;
      if (timestamp) {
        firstTimestamp ||= timestamp;
        lastTimestamp = timestamp;
      }

      if (entry.type === 'session_meta') {
        id = entry.payload?.id || entry.payload?.session_id || id;
        workspacePath = entry.payload?.cwd;
        gitBranch = entry.payload?.git?.branch;
        continue;
      }

      if (entry.type === 'event_msg') {
        if (entry.payload?.type === 'task_started') {
          turnRunning = true;
          interrupted = false;
        } else if (entry.payload?.type === 'task_complete') {
          turnRunning = false;
        } else if (entry.payload?.type === 'turn_aborted') {
          turnRunning = false;
          interrupted = true;
        }
        continue;
      }

      if (entry.type !== 'response_item' || entry.payload?.type !== 'message') continue;
      if (entry.payload.role !== 'user' && entry.payload.role !== 'assistant') continue;

      const rawTextContent = (entry.payload.content || [])
        .filter(block => block.type === 'input_text' || block.type === 'output_text')
        .map(block => block.text || '')
        .join('\n')
        .trim();
      const textContent = entry.payload.role === 'user'
        ? this.stripInjectedContext(rawTextContent)
        : rawTextContent;
      if (!textContent) continue;

      messages.push({
        role: entry.payload.role,
        textContent,
        toolUses: [],
        timestamp: timestamp || new Date(birthtimeMs || Date.now()).toISOString(),
        hasError: false,
        isInterrupted: false,
        hasQuestion: false,
        isRateLimited: false,
      });
    }

    const firstUser = messages.find(message => message.role === 'user');
    if (!firstUser) return null;

    const assistantMessages = messages.filter(message => message.role === 'assistant');
    const firstAssistant = assistantMessages[0];
    const lastAssistant = assistantMessages[assistantMessages.length - 1];
    const titleLine = firstUser.textContent.split('\n')[0].trim();
    const title = this.truncate(titleLine, MAX_TITLE_LENGTH);
    const description = firstAssistant
      ? this.truncate(firstAssistant.textContent.split('\n\n')[0], MAX_DESCRIPTION_LENGTH)
      : '';
    const lastMessage = lastAssistant
      ? this.truncate(lastAssistant.textContent.split('\n').filter(Boolean).at(-1) || '', MAX_LAST_MESSAGE_LENGTH)
      : '';
    const createdAt = new Date(firstTimestamp || birthtimeMs || Date.now());
    const updatedAt = new Date(lastTimestamp || firstTimestamp || birthtimeMs || Date.now());
    const status = turnRunning ? 'in-progress' : assistantMessages.length > 0 || interrupted ? 'in-review' : 'todo';

    return {
      id,
      provider: 'codex',
      title,
      description,
      category: this._classifier.classify(title, description, messages),
      status,
      lastMessage,
      agents: [{ id: 'codex-main', name: 'Codex', avatar: '', isActive: turnRunning }],
      gitBranch,
      hasError: false,
      isInterrupted: interrupted,
      hasQuestion: false,
      isRateLimited: false,
      createdAt,
      updatedAt,
      lastActivityAt: updatedAt,
      filePath,
      workspacePath,
    };
  }

  private truncate(value: string, limit: number): string {
    const trimmed = value.trim();
    return trimmed.length > limit ? `${trimmed.slice(0, limit - 3)}...` : trimmed;
  }

  /** Codex stores injected project/environment context in the first user item. */
  private stripInjectedContext(value: string): string {
    return value
      .replace(/<recommended_plugins>[\s\S]*?<\/recommended_plugins>/gi, '')
      .replace(/(?:^|\n)#{1,6}\s+AGENTS\.md instructions(?: for [^\n]+)?\s*\n+<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, '')
      .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '')
      .trim();
  }
}
