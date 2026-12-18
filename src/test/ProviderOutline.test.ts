import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

describe('conversation provider outline', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../webview/src/components/TaskCard.svelte'), 'utf8');

  it('marks Codex and Claude cards with provider-specific classes and colors', () => {
    expect(source).toContain("conversation.provider === 'codex'");
    expect(source).toContain('provider-codex');
    expect(source).toContain('provider-claude');
    expect(source).toContain('--provider-color');
    expect(source).toContain('border: 1px solid var(--provider-color)');
    expect(source).toContain("'rgba(110, 231, 183, 0.48)'");
    expect(source).toContain("'rgba(251, 191, 137, 0.48)'");
    expect(source).not.toContain('border: 2px solid var(--provider-color)');
    expect(source).not.toContain('provider-pill');
  });
});
