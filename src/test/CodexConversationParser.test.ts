import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import { CodexConversationParser } from '../providers/CodexConversationParser';

vi.mock('fs/promises', () => ({
  stat: vi.fn(),
  readFile: vi.fn(),
}));

const mockStat = vi.mocked(fsp.stat);
const mockReadFile = vi.mocked(fsp.readFile);

function line(type: string, payload: Record<string, unknown>, timestamp: string) {
  return JSON.stringify({ timestamp, type, payload });
}

describe('CodexConversationParser', () => {
  let parser: CodexConversationParser;

  beforeEach(() => {
    parser = new CodexConversationParser();
    vi.clearAllMocks();
  });

  async function parse(lines: string[]) {
    const content = lines.join('\n');
    mockStat.mockResolvedValue({ size: Buffer.byteLength(content), birthtimeMs: Date.now() } as any);
    mockReadFile.mockResolvedValue(content);
    return parser.parseFile('/home/user/.codex/sessions/2026/10/21/rollout-test.jsonl');
  }

  it('parses a completed Codex session and records its provider and workspace', async () => {
    const conversation = await parse([
      line('session_meta', {
        id: 'codex-session-1', cwd: '/work/claudine', git: { branch: 'feature/codex' },
        timestamp: '2026-10-21T10:00:00.000Z',
      }, '2026-10-21T10:00:00.000Z'),
      line('event_msg', { type: 'task_started' }, '2026-10-21T10:00:01.000Z'),
      line('response_item', {
        type: 'message', role: 'user', content: [{
          type: 'input_text',
          text: '<recommended_plugins>...</recommended_plugins>\n<environment_context><cwd>/work/claudine</cwd></environment_context>\nAdd Codex support',
        }],
      }, '2026-10-21T10:00:02.000Z'),
      line('response_item', {
        type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Implemented Codex support.' }],
      }, '2026-10-21T10:00:03.000Z'),
      line('event_msg', { type: 'task_complete' }, '2026-10-21T10:00:04.000Z'),
    ]);

    expect(conversation).toMatchObject({
      id: 'codex-session-1',
      provider: 'codex',
      title: 'Add Codex support',
      description: 'Implemented Codex support.',
      lastMessage: 'Implemented Codex support.',
      status: 'in-review',
      workspacePath: '/work/claudine',
      gitBranch: 'feature/codex',
    });
    expect(conversation?.agents[0]).toMatchObject({ id: 'codex-main', name: 'Codex', isActive: false });
  });

  it('keeps a session in progress while its latest Codex turn is running', async () => {
    const conversation = await parse([
      line('session_meta', { id: 'codex-session-2', cwd: '/work/claudine' }, '2026-10-21T10:00:00.000Z'),
      line('response_item', {
        type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run the tests' }],
      }, '2026-10-21T10:00:01.000Z'),
      line('event_msg', { type: 'task_started' }, '2026-10-21T10:00:02.000Z'),
    ]);

    expect(conversation?.status).toBe('in-progress');
    expect(conversation?.agents[0].isActive).toBe(true);
  });

  it('marks an aborted Codex turn as interrupted', async () => {
    const conversation = await parse([
      line('session_meta', { id: 'codex-session-3', cwd: '/work/claudine' }, '2026-10-21T10:00:00.000Z'),
      line('response_item', {
        type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Stop this task' }],
      }, '2026-10-21T10:00:01.000Z'),
      line('event_msg', { type: 'task_started' }, '2026-10-21T10:00:02.000Z'),
      line('event_msg', { type: 'turn_aborted' }, '2026-10-21T10:00:03.000Z'),
    ]);

    expect(conversation).toMatchObject({ status: 'in-review', isInterrupted: true });
  });

  it('ignores sessions that contain no user prompt', async () => {
    const conversation = await parse([
      line('session_meta', { id: 'empty', cwd: '/work/claudine' }, '2026-10-21T10:00:00.000Z'),
      line('event_msg', { type: 'thread_settings_applied' }, '2026-10-21T10:00:01.000Z'),
    ]);

    expect(conversation).toBeNull();
  });

  // BUG11 — injected Codex bootstrap context is not a real user prompt.
  it('ignores bootstrap-only sessions containing AGENTS.md instructions', async () => {
    const conversation = await parse([
      line('session_meta', { id: 'bootstrap-only', cwd: '/work/claudine' }, '2026-10-21T10:00:00.000Z'),
      line('response_item', {
        type: 'message', role: 'user', content: [
          { type: 'input_text', text: '<recommended_plugins>Available plugins</recommended_plugins>' },
          { type: 'input_text', text: '# AGENTS.md instructions for /work/claudine\n\n<INSTRUCTIONS>Project rules</INSTRUCTIONS>' },
          { type: 'input_text', text: '<environment_context><cwd>/work/claudine</cwd></environment_context>' },
        ],
      }, '2026-10-21T10:00:01.000Z'),
    ]);

    expect(conversation).toBeNull();
  });
});
