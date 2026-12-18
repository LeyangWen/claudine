/**
 * Filter bar default — the board opens with the category filter bar showing;
 * the toolbar button still closes it.
 */
import { describe, it, expect } from 'vitest';
import { filterBarOpen, matchesConversationFilter } from '../../webview/src/stores/conversations';
import type { Conversation } from '../../webview/src/lib/vscode';

describe('Filter bar', () => {
  it('is open when the board opens', () => {
    let value: boolean | undefined;
    filterBarOpen.subscribe(v => { value = v; })();
    expect(value).toBe(true);
  });

  const conversation = (provider: 'claude' | 'codex', category: Conversation['category'] = 'task'): Conversation => ({
    id: `${provider}-${category}`,
    provider,
    title: 'Test',
    description: '',
    category,
    status: 'todo',
    lastMessage: '',
    agents: [],
    hasError: false,
    isInterrupted: false,
    hasQuestion: false,
    isRateLimited: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  it('filters cards by Claude or Codex provider chips', () => {
    expect(matchesConversationFilter(conversation('codex'), new Set(['codex']))).toBe(true);
    expect(matchesConversationFilter(conversation('claude'), new Set(['codex']))).toBe(false);
    expect(matchesConversationFilter(conversation('claude'), new Set(['claude']))).toBe(true);
  });

  it('ORs provider chips and ANDs them with category chips', () => {
    const bothProviders = new Set(['claude', 'codex'] as const);
    expect(matchesConversationFilter(conversation('claude'), bothProviders)).toBe(true);
    expect(matchesConversationFilter(conversation('codex'), bothProviders)).toBe(true);

    const codexBugs = new Set(['codex', 'bug'] as const);
    expect(matchesConversationFilter(conversation('codex', 'bug'), codexBugs)).toBe(true);
    expect(matchesConversationFilter(conversation('codex', 'task'), codexBugs)).toBe(false);
    expect(matchesConversationFilter(conversation('claude', 'bug'), codexBugs)).toBe(false);
  });

  it('treats older cards without a provider as Claude', () => {
    const legacy = { ...conversation('claude') };
    delete legacy.provider;
    expect(matchesConversationFilter(legacy, new Set(['claude']))).toBe(true);
    expect(matchesConversationFilter(legacy, new Set(['codex']))).toBe(false);
  });
});
