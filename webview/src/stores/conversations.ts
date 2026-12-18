import { writable, derived, get } from 'svelte/store';
import { vscode } from '../lib/vscode';
import type { Conversation, ConversationStatus, ConversationProvider, CategoryFilter, StarMark, ClaudineSettings, ProjectGroup, IndexingPhase, ProjectManifestEntry } from '../lib/vscode';
import { t } from './locale';

// Main conversations store
export const conversations = writable<Conversation[]>([]);

// ── Indexing progress (standalone progressive loading) ────────────────

export interface IndexingProgress {
  phase: IndexingPhase;
  totalProjects: number;
  scannedProjects: number;
  totalFiles: number;
  scannedFiles: number;
  currentProject?: string;
}

export const indexingProgress = writable<IndexingProgress>({
  phase: 'idle', totalProjects: 0, scannedProjects: 0,
  totalFiles: 0, scannedFiles: 0
});

export const projectManifest = writable<ProjectManifestEntry[]>([]);

export const indexingPercent = derived(indexingProgress, ($p) => {
  if ($p.totalFiles === 0) return 0;
  return Math.round(($p.scannedFiles / $p.totalFiles) * 100);
});

// Settings store
export const settings = writable<ClaudineSettings>({
  imageGenerationApi: 'none',
  claudeCodePath: '~/.claude',
  enableSummarization: false,
  hasApiKey: false,
  toolbarLocation: 'sidebar',
  autoRestartAfterRateLimit: false,
  showTaskIcon: true,
  showTaskDescription: true,
  showTaskLatest: true,
  showTaskGitBranch: true
});

// Error messages store
export const errors = writable<string[]>([]);

// UI state stores
export const searchQuery = writable('');
export const searchMode = writable<'fade' | 'hide'>('fade');
export const focusedConversationId = writable<string | null>(null);
// Compact view is on when the board opens; the toolbar button switches to full view.
export const compactView = writable(true);
// The category filter bar is open when the board opens; its toolbar button closes it.
export const filterBarOpen = writable(true);
export const collapsedCardIds = writable<Set<string>>(new Set());

// Card filters: selections within a group are ORed; provider, category, and
// star groups are ANDed. Empty groups do not constrain the result.
export const activeCategories = writable<Set<CategoryFilter>>(new Set());

export function toggleCategory(cat: CategoryFilter) {
  activeCategories.update(set => {
    const next = new Set(set);
    if (next.has(cat)) next.delete(cat);
    else next.add(cat);
    return next;
  });
}

export function clearCategoryFilter() {
  activeCategories.set(new Set());
}

export function toggleCardCollapsed(id: string) {
  collapsedCardIds.update(set => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
}

// Draft ideas (webview-only, not backed by JSONL files)
export const drafts = writable<Conversation[]>([]);

let draftCounter = 0;

function syncDraftsToExtension() {
  const current = get(drafts);
  vscode.postMessage({
    type: 'saveDrafts',
    drafts: current.map(d => ({ id: d.id, title: d.title }))
  });
}

function makeDraftConversation(id: string, title: string): Conversation {
  return {
    id, title,
    description: '',
    category: 'task',
    status: 'todo',
    lastMessage: '',
    agents: [],
    hasError: false,
    isInterrupted: false,
    hasQuestion: false,
    isRateLimited: false,
    isDraft: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

export function addDraft(title: string) {
  const draft = makeDraftConversation(`draft-${Date.now()}-${++draftCounter}`, title);
  drafts.update(d => [...d, draft]);
  syncDraftsToExtension();
}

export function removeDraft(id: string) {
  drafts.update(d => d.filter(draft => draft.id !== id));
  syncDraftsToExtension();
}

export function updateDraft(id: string, title: string) {
  drafts.update(d => d.map(draft => draft.id === id ? { ...draft, title } : draft));
  syncDraftsToExtension();
}

export function loadDraftsFromExtension(items: Array<{ id: string; title: string }>) {
  drafts.set(items.map(item => makeDraftConversation(item.id, item.title)));
}

// ID of the earliest conversation in the workspace (by createdAt)
export const firstConversationId = derived(conversations, ($conversations) => {
  if ($conversations.length === 0) return null;
  let earliest = $conversations[0];
  for (const c of $conversations) {
    if (new Date(c.createdAt) < new Date(earliest.createdAt)) {
      earliest = c;
    }
  }
  return earliest.id;
});

export interface ForkLinks {
  byId: Map<string, Conversation>;
  /** Parent id -> the forks made from it that are on the board, in the order they were made. */
  forks: Map<string, Conversation[]>;
  /**
   * Card id -> its letter in its fork family: A for the original, then B, C, ...
   * for every fork in the family in the order they were made. Cards with no
   * forks and no parent on the board have none.
   */
  letter: Map<string, string>;
}

/** Oldest fork first; a fork with no known fork time counts as the newest. */
function byForkTime(a: Conversation, b: Conversation): number {
  if (a.forkedAt !== b.forkedAt) {
    if (!a.forkedAt) return 1;
    if (!b.forkedAt) return -1;
    return a.forkedAt < b.forkedAt ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Family letters in spreadsheet order: 0 -> A, 25 -> Z, 26 -> AA. */
export function familyLetter(index: number): string {
  let letters = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  }
  return letters;
}

/** Lineage code: "A" for the original, "<parent letter>-<own letter>" for a fork. */
export function lineageCode(links: ForkLinks, conv: Conversation): string | undefined {
  const own = links.letter.get(conv.id);
  if (!own) return undefined;
  const parent = conv.forkedFrom ? links.letter.get(conv.forkedFrom) : undefined;
  return parent ? `${parent}-${own}` : own;
}

/** Fork links between cards, from each fork's forkedFrom. */
export const forkLinks = derived(conversations, ($conversations): ForkLinks => {
  const byId = new Map($conversations.map(c => [c.id, c]));
  const forks = new Map<string, Conversation[]>();
  for (const c of $conversations) {
    if (!c.forkedFrom || !byId.has(c.forkedFrom)) continue;
    const list = forks.get(c.forkedFrom);
    if (list) list.push(c);
    else forks.set(c.forkedFrom, [c]);
  }
  for (const list of forks.values()) list.sort(byForkTime);

  // A family is everything forked, directly or not, from one card whose own
  // parent is not on the board (the original).
  const rootOf = (c: Conversation): Conversation => {
    const seen = new Set<string>();
    while (c.forkedFrom && byId.has(c.forkedFrom) && !seen.has(c.id)) {
      seen.add(c.id);
      c = byId.get(c.forkedFrom)!;
    }
    return c;
  };
  const families = new Map<string, Conversation[]>();
  for (const c of $conversations) {
    if (!c.forkedFrom || !byId.has(c.forkedFrom)) continue;
    const root = rootOf(c);
    const members = families.get(root.id);
    if (members) members.push(c);
    else families.set(root.id, [c]);
  }
  const letter = new Map<string, string>();
  for (const [rootId, members] of families) {
    letter.set(rootId, familyLetter(0));
    members.sort(byForkTime);
    members.forEach((c, i) => letter.set(c.id, familyLetter(i + 1)));
  }
  return { byId, forks, letter };
});

/** The parent's title when the fork was made: Claude Code appends " (fork)". */
export function parentTitleOf(forkTitle: string): string {
  return forkTitle.replace(/ \(fork\)$/, '');
}

/** Derived rate-limit banner state: active when any conversation is rate-limited. */
export const rateLimitInfo = derived(conversations, ($conversations) => {
  const limited = $conversations.filter(c => c.isRateLimited);
  if (limited.length === 0) return { active: false, resetDisplay: '', conversationCount: 0 };
  // Use the first rate-limited conversation's display info
  const first = limited.find(c => c.rateLimitResetDisplay) || limited[0];
  return {
    active: true,
    resetDisplay: first.rateLimitResetDisplay || 'soon',
    conversationCount: limited.length
  };
});

// ── Multi-project grouping (standalone mode) ─────────────────────────

/** Extract a short display name from a workspace path. */
function projectDisplayName(wsPath: string): string {
  const parts = wsPath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || wsPath;
}

/** Conversations grouped by workspace path, sorted by most recently active. */
export const projectGroups = derived(conversations, ($conversations) => {
  const map = new Map<string, Conversation[]>();

  for (const c of $conversations) {
    const key = c.workspacePath || '(unknown)';
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(c);
  }

  const groups: ProjectGroup[] = [];
  for (const [wsPath, convs] of map) {
    const nonArchived = convs.filter(c => c.status !== 'archived');
    groups.push({
      name: projectDisplayName(wsPath),
      path: wsPath,
      conversations: convs,
      activeCount: nonArchived.length,
      inProgressCount: convs.filter(c => c.status === 'in-progress').length,
      needsAttention: convs.some(c => c.hasError || c.hasQuestion || c.isInterrupted || c.status === 'needs-input'),
    });
  }

  // Sort: projects with in-progress work first, then by most recent activity
  groups.sort((a, b) => {
    if (a.inProgressCount !== b.inProgressCount) return b.inProgressCount - a.inProgressCount;
    if (a.needsAttention !== b.needsAttention) return a.needsAttention ? -1 : 1;
    const aLatest = Math.max(...a.conversations.map(c => new Date(c.updatedAt).getTime()));
    const bLatest = Math.max(...b.conversations.map(c => new Date(c.updatedAt).getTime()));
    return bLatest - aLatest;
  });

  return groups;
});

/** Which project paths are currently expanded in the multi-project view. */
export const expandedProjects = writable<Set<string>>(new Set());

export function toggleProjectExpanded(path: string) {
  expandedProjects.update(set => {
    const next = new Set(set);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return next;
  });
}

export function expandAllProjects() {
  const groups = get(projectGroups);
  expandedProjects.set(new Set(groups.map(g => g.path)));
}

export function collapseAllProjects() {
  expandedProjects.set(new Set());
}

/** The currently selected/focused project in single-project navigation mode. */
export const selectedProjectPath = writable<string | null>(null);

// IDs returned by extension-side JSONL full-text search
export const extensionSearchMatchIds = writable<Set<string> | null>(null);

// Derived: which conversation IDs match the search (local fields + extension JSONL results)
export const searchMatchIds = derived(
  [conversations, searchQuery, extensionSearchMatchIds],
  ([$conversations, $searchQuery, $extIds]) => {
    if (!$searchQuery.trim()) return null; // null = no active filter
    const q = $searchQuery.toLowerCase();
    const ids = new Set<string>();
    // Local field-level matches (visible card text)
    for (const c of $conversations) {
      const hay = `${c.title} ${c.description} ${c.lastMessage} ${c.gitBranch || ''} ${c.agents.map(a => a.name).join(' ')}`.toLowerCase();
      if (hay.includes(q)) ids.add(c.id);
    }
    // Merge extension-side JSONL matches
    if ($extIds) {
      for (const id of $extIds) ids.add(id);
    }
    return ids;
  }
);

function groupByStatus(convs: Conversation[]): Record<ConversationStatus, Conversation[]> {
  const grouped: Record<ConversationStatus, Conversation[]> = {
    'todo': [],
    'needs-input': [],
    'in-progress': [],
    'in-review': [],
    'parked': [],
    'done': [],
    'cancelled': [],
    'archived': []
  };
  for (const conv of convs) {
    grouped[conv.status].push(conv);
  }
  return grouped;
}

// Writable store for conversations grouped by status.
// svelte-dnd-action needs to mutate the item arrays directly during drag
// operations, so this cannot be a derived (read-only) store.
// We sync it EXPLICITLY (not via subscription) to avoid overwriting DnD state.
export const conversationsByStatus = writable<Record<ConversationStatus, Conversation[]>>(
  groupByStatus([])
);

/** Set conversations from extension messages and sync the board columns. */
export function setConversations(convs: Conversation[]) {
  conversations.set(convs);
  conversationsByStatus.set(groupByStatus(convs));
}

/** Update a single conversation from the extension and sync the board columns. */
export function upsertConversation(conv: Conversation) {
  let all: Conversation[] = [];
  conversations.update(convs => {
    const idx = convs.findIndex(c => c.id === conv.id);
    if (idx !== -1) { convs[idx] = conv; }
    else { convs.push(conv); }
    all = convs;
    return convs;
  });
  conversationsByStatus.set(groupByStatus(all));
}

/** Remove conversations by ID and sync the board columns. */
export function removeConversations(ids: string[]) {
  const idSet = new Set(ids);
  let all: Conversation[] = [];
  conversations.update(convs => {
    all = convs.filter(c => !idSet.has(c.id));
    return all;
  });
  conversationsByStatus.set(groupByStatus(all));
}

/** Append conversations from one project (progressive loading). */
export function appendProjectConversations(projectPath: string, newConvs: Conversation[]) {
  let all: Conversation[] = [];
  conversations.update(existing => {
    // Remove any previous conversations for this project (in case of re-scan)
    const filtered = existing.filter(c => c.workspacePath !== projectPath);
    all = [...filtered, ...newConvs];
    return all;
  });
  conversationsByStatus.set(groupByStatus(all));
}

// Column definitions (reactive — titles update when locale strings arrive)
export interface ColumnDef {
  id: ConversationStatus;
  title: string;
  color: string;
}

export const columns = derived(t, ($t) => [
  { id: 'todo' as ConversationStatus, title: $t('column.todo', 'To Do'), color: '#6b7280' },
  { id: 'needs-input' as ConversationStatus, title: $t('column.needsInput', 'Needs Input'), color: '#f59e0b' },
  { id: 'in-progress' as ConversationStatus, title: $t('column.inProgress', 'In Progress'), color: '#3b82f6' },
  { id: 'in-review' as ConversationStatus, title: $t('column.inReview', 'In Review'), color: '#8b5cf6' },
  { id: 'parked' as ConversationStatus, title: $t('column.parked', 'Parked'), color: '#14b8a6' },
  { id: 'done' as ConversationStatus, title: $t('column.done', 'Done'), color: '#10b981' },
]);

// Archive column (rendered separately, togglable)
export const archiveColumn = derived(t, ($t) => ({
  id: 'archived' as ConversationStatus,
  title: $t('column.archived', 'Archived'),
  color: '#4b5563',
}));

/** Star marks in the order the star button cycles through them. */
export const starMarks: StarMark[] = ['starred', 'paused', 'almost-done'];
export const providerMarks: ConversationProvider[] = ['claude', 'codex'];

/**
 * Whether a card matches the provider/category/star selections in the filter bar.
 * Codex cards are hidden unless the Codex chip is on: with no provider chip
 * selected the board shows Claude cards only.
 */
export function matchesConversationFilter(conversation: Conversation, filters: Set<CategoryFilter>): boolean {
  const provider = conversation.provider ?? 'claude';
  const selectedProviders = providerMarks.filter(mark => filters.has(mark));
  if (selectedProviders.length > 0 ? !filters.has(provider) : provider === 'codex') return false;
  if (filters.size === 0) return true;

  const selectedStars = starMarks.filter(mark => filters.has(mark));
  if (selectedStars.length > 0 && (!conversation.star || !filters.has(conversation.star))) return false;

  const categories: Conversation['category'][] = ['bug', 'improvement', 'report', 'task'];
  const selectedCategories = categories.filter(category => filters.has(category));
  if (selectedCategories.length > 0 && !filters.has(conversation.category)) return false;

  return true;
}

/** The star button cycles none -> starred -> paused -> almost-done -> none. */
export function nextStar(star: StarMark | undefined): StarMark | undefined {
  if (!star) return starMarks[0];
  return starMarks[starMarks.indexOf(star) + 1];
}

// Helper function to get category details
export function getCategoryDetails(category: CategoryFilter): {
  icon: string;
  color: string;
  label: string;
} {
  const categories: Record<CategoryFilter, { icon: string; color: string; label: string }> = {
    'starred': { icon: '⭐', color: '#eab308', label: 'Starred' },
    'paused': { icon: '⏸️', color: '#06b6d4', label: 'Paused' },
    'almost-done': { icon: '🏁', color: '#ff2d2d', label: 'Almost done' },
    'claude': { icon: '◈', color: '#d97757', label: 'Claude' },
    'codex': { icon: '✦', color: '#10a37f', label: 'Codex' },
    'bug': { icon: '🐛', color: '#ef4444', label: 'Bug' },
    'improvement': { icon: '📈', color: '#f59e0b', label: 'Improvement' },
    'report': { icon: '📊', color: '#3b82f6', label: 'Report' },
    'task': { icon: '📋', color: '#6b7280', label: 'Task' }
  };

  // Saved boards can still hold categories this version no longer has
  return categories[category] || categories.task;
}

// Actions
export function addError(message: string) {
  errors.update(e => [...e, message]);
  // Auto-clear after 5 seconds
  setTimeout(() => {
    errors.update(e => e.filter(err => err !== message));
  }, 5000);
}

export function expandAllCards() {
  const convs = get(conversations);
  // XOR: add auto-compact IDs so they flip to expanded
  collapsedCardIds.set(new Set(
    convs.filter(c => c.status === 'done' || c.status === 'cancelled' || c.status === 'archived')
      .map(c => c.id)
  ));
}

export function collapseAllCards() {
  const convs = get(conversations);
  // XOR: add non-auto-compact IDs so they flip to collapsed
  collapsedCardIds.set(new Set(
    convs.filter(c => c.status !== 'done' && c.status !== 'cancelled' && c.status !== 'archived')
      .map(c => c.id)
  ));
}

export function updateConversationStatus(id: string, newStatus: ConversationStatus) {
  conversations.update(convs =>
    convs.map(c => c.id === id ? { ...c, status: newStatus } : c)
  );
}

// ── Zoom ──────────────────────────────────────────────────────────────

export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 1.5;
export const ZOOM_STEP = 0.1;
export const ZOOM_DEFAULT = 1.0;

export const zoomLevel = writable<number>(ZOOM_DEFAULT);

export function zoomIn() {
  zoomLevel.update(z => Math.min(ZOOM_MAX, Math.round((z + ZOOM_STEP) * 10) / 10));
  vscode.mergeState({ zoomLevel: get(zoomLevel) });
}

export function zoomOut() {
  zoomLevel.update(z => Math.max(ZOOM_MIN, Math.round((z - ZOOM_STEP) * 10) / 10));
  vscode.mergeState({ zoomLevel: get(zoomLevel) });
}

export function zoomReset() {
  zoomLevel.set(ZOOM_DEFAULT);
  vscode.mergeState({ zoomLevel: ZOOM_DEFAULT });
}

export function restoreZoom() {
  const state = vscode.getState<{ zoomLevel?: number }>();
  if (state?.zoomLevel !== undefined) {
    zoomLevel.set(state.zoomLevel);
  }
}

// ── Column Width ──────────────────────────────────────────────────────

/**
 * Persisted shared column width (px). Every non-narrow column uses it, so
 * the columns are always equal. null = auto/default flex layout.
 */
export const columnWidth = writable<number | null>(null);

export function setColumnWidth(width: number | null) {
  columnWidth.set(width);
  vscode.mergeState({ columnWidth: width });
}

export function resetColumnWidth() {
  setColumnWidth(null);
}

export function restoreColumnWidth() {
  const state = vscode.getState<{ columnWidth?: number | null }>();
  if (typeof state?.columnWidth === 'number') {
    columnWidth.set(state.columnWidth);
  }
}

// ── Pane Heights (standalone multi-project view) ──────────────────────

/** Persisted pane heights (px) keyed by project path. null = auto/default flex layout. */
export const paneHeights = writable<Record<string, number | null>>({});

export function setPaneHeight(path: string, height: number | null) {
  paneHeights.update(h => ({ ...h, [path]: height }));
  vscode.mergeState({ paneHeights: get(paneHeights) });
}

export function resetAllPaneHeights() {
  paneHeights.set({});
  vscode.mergeState({ paneHeights: {} });
}

export function restorePaneHeights() {
  const state = vscode.getState<{ paneHeights?: Record<string, number | null> }>();
  if (state?.paneHeights) {
    paneHeights.set(state.paneHeights);
  }
}
