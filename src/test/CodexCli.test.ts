import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveCodexExecutable } from '../services/CodexCli';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('resolveCodexExecutable', () => {
  // BUG9: Cursor terminals may not inherit the extension host's injected PATH.
  it('finds Codex inside the OpenAI Cursor extension when PATH has no codex', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claudine-codex-cli-'));
    tempDirs.push(root);
    const extensionPath = path.join(root, 'openai.chatgpt-1.2.3');
    const executable = path.join(extensionPath, 'bin', 'macos-aarch64', 'codex');
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, '');

    expect(resolveCodexExecutable({ extensionPaths: [extensionPath], pathValue: '' })).toBe(executable);
  });

  it('falls back to codex when no executable can be resolved', () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claudine-empty-home-'));
    tempDirs.push(emptyHome);
    expect(resolveCodexExecutable({ extensionPaths: [], pathValue: '', homeDir: emptyHome })).toBe('codex');
  });
});
