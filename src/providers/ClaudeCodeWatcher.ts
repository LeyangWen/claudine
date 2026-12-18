import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { IPlatformAdapter, Disposable } from '../platform/IPlatformAdapter';
import { ConversationParser } from './ConversationParser';
import { CodexConversationParser } from './CodexConversationParser';
import { StateManager } from '../services/StateManager';
import { SummaryService } from '../services/SummaryService';
import { ImageGenerator } from '../services/ImageGenerator';
import { LineageNode, resolveForkParents } from '../services/ForkLineage';
import { Conversation, ProjectManifestEntry } from '../types';
import { MAX_IMAGE_FILE_SIZE_BYTES, REVIEW_SETTLE_MS } from '../constants';

/** Patterns that identify OS temp/system directories to auto-exclude in standalone mode. */
const EXCLUDED_PATH_PATTERNS = [
  /\/var\/folders\//,       // macOS temp (also /private/var/folders/)
  /\/tmp\//,                // Unix /tmp
  /\\Temp\\/i,              // Windows %TEMP%
  /\/\.Trash\//,            // macOS Trash
  /\\Recycle\.Bin\\/i,      // Windows Recycle Bin
];

/** Claude Code caps a project directory name at this many characters. */
const MAX_PROJECT_DIR_NAME_LENGTH = 200;

export class ClaudeCodeWatcher {
  private _watcherDisposables: Disposable[] = [];
  private _parser: ConversationParser;
  private _codexParser: CodexConversationParser;
  private _summaryService: SummaryService;
  private _imageGenerator: ImageGenerator | undefined;
  private _claudePath: string;
  private _codexPath: string;
  private _excludedWorkspacePath: string | undefined;
  private _iconPending = new Set<string>();
  /** BUG6: parsed in-review updates held back for REVIEW_SETTLE_MS, by file. */
  private _pendingReview = new Map<string, { conversation: Conversation; timer: ReturnType<typeof setTimeout> }>();

  /** Clear the pending-icon set so regeneration can pick up all conversations. */
  public clearPendingIcons() {
    this._iconPending.clear();
  }

  constructor(
    private readonly _stateManager: StateManager,
    private readonly _platform: IPlatformAdapter,
    imageGenerator?: ImageGenerator
  ) {
    this._parser = new ConversationParser();
    this._codexParser = new CodexConversationParser();
    this._summaryService = new SummaryService();
    this._imageGenerator = imageGenerator;
    this._summaryService.init(_platform);
    this._claudePath = this.getClaudePath();
    this._codexPath = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

    // When running in Extension Development Host, exclude the extension's own
    // workspace so that development conversations don't appear in the EDH board.
    if (_platform.isDevelopmentMode()) {
      this._excludedWorkspacePath = _platform.getExtensionPath();
      if (this._excludedWorkspacePath) {
        console.log(`Claudine: Development mode — excluding extension workspace: ${this._excludedWorkspacePath}`);
      }
    }
  }

  /** Resolved path to the Claude Code data directory. */
  public get claudePath(): string {
    return this._claudePath;
  }

  /** Whether the file system watcher is active. */
  public get isWatching(): boolean {
    return this._watcherDisposables.length > 0;
  }

  /** Number of files held in the incremental parse cache. */
  public get parseCacheSize(): number {
    return this._parser.cacheSize;
  }

  private getClaudePath(): string {
    const configPath = this._platform.getConfig<string>('claudeCodePath', '~/.claude');
    return configPath.replace('~', os.homedir());
  }

  public startWatching() {
    this.setupFileWatcher();
    // Initial scan
    this.refresh();
  }

  /** Set up the file system watcher without triggering an initial scan. */
  public setupFileWatcher() {
    // Watch the Claude Code projects directory for JSONL changes
    const projectsPath = path.join(this._claudePath, 'projects');

    try {
      this._watcherDisposables.push(this._platform.watchFiles(projectsPath, '**/*.jsonl', {
        onCreate: (filePath) => this.onFileChanged(filePath),
        onChange: (filePath) => this.onFileChanged(filePath),
        onDelete: (filePath) => this.onFileDeleted(filePath)
      }));

      console.log(`Claudine: Watching ${projectsPath} for changes`);
    } catch (error) {
      console.error('Claudine: Error setting up file watcher', error);
    }

    const codexSessionsPath = path.join(this._codexPath, 'sessions');
    try {
      this._watcherDisposables.push(this._platform.watchFiles(codexSessionsPath, '**/*.jsonl', {
        onCreate: (filePath) => this.onCodexFileChanged(filePath),
        onChange: (filePath) => this.onCodexFileChanged(filePath),
        onDelete: (filePath) => this.onCodexFileDeleted(filePath),
      }));
      console.log(`Claudine: Watching ${codexSessionsPath} for Codex changes`);
    } catch (error) {
      console.error('Claudine: Error setting up Codex file watcher', error);
    }
  }

  public stopWatching() {
    for (const watcher of this._watcherDisposables) watcher.dispose();
    this._watcherDisposables = [];
    for (const pending of this._pendingReview.values()) clearTimeout(pending.timer);
    this._pendingReview.clear();
  }

  public async refresh() {
    try {
      const conversations = await this.scanForConversations();
      console.log(`Claudine: Found ${conversations.length} conversations`);
      this._stateManager.setConversations(conversations);

      // Kick off async summarization for uncached conversations (non-blocking)
      this._summaryService.summarizeUncached(conversations, (id, summary) => {
        const existing = this._stateManager.getConversation(id);
        if (existing) {
          this._stateManager.updateConversation({
            ...existing,
            originalTitle: existing.originalTitle || existing.title,
            originalDescription: existing.originalDescription || existing.description,
            title: summary.title,
            description: summary.description,
            lastMessage: summary.lastMessage
          });
        }
      });

      // Kick off async icon generation for conversations without icons
      this.generateIcons(conversations);
    } catch (error) {
      console.error('Claudine: Error refreshing conversations', error);
    }
  }

  private async onFileChanged(filePath: string) {
    // Only process top-level JSONL files (not subagent files)
    if (this.isSubagentFile(filePath)) return;

    // Skip files from the extension's own workspace when in EDH
    if (this._excludedWorkspacePath && this.isFromExcludedWorkspace(filePath)) return;

    // BUG2: Only process files that belong to the current workspace's project
    // directory. The file watcher covers all projects, so we must filter here.
    if (!this.isFromCurrentWorkspace(filePath)) return;

    try {
      const conversation = await this._parser.parseFile(filePath);
      if (conversation) {
        this.settleAndApply(filePath, conversation);
      }
    } catch (error) {
      console.error(`Claudine: Error parsing file ${filePath}`, error);
    }
  }

  private async onCodexFileChanged(filePath: string) {
    try {
      const conversation = await this._codexParser.parseFile(filePath);
      if (!conversation || !this.isConversationInCurrentWorkspace(conversation)) return;
      this.applyConversation(conversation);
    } catch (error) {
      console.error(`Claudine: Error parsing Codex file ${filePath}`, error);
    }
  }

  private onCodexFileDeleted(filePath: string) {
    const conversation = this._stateManager.getConversations().find(item => item.filePath === filePath);
    if (conversation) this._stateManager.removeConversation(conversation.id);
  }

  private isConversationInCurrentWorkspace(conversation: Conversation): boolean {
    const workspaceFolders = this._platform.getWorkspaceFolders();
    if (!workspaceFolders || workspaceFolders.length === 0) return true;
    if (!conversation.workspacePath) return false;
    const conversationPath = path.resolve(conversation.workspacePath);
    if (this._excludedWorkspacePath && path.resolve(this._excludedWorkspacePath) === conversationPath) return false;
    return workspaceFolders.some(folder => path.resolve(folder) === conversationPath);
  }

  /**
   * BUG6: hold an in-progress → in-review move for REVIEW_SETTLE_MS. A write
   * that arrives meanwhile replaces the held update (or cancels it, when it
   * shows the session working again); the deadline is not pushed back, so a
   * session that keeps appending bookkeeping records still reaches review.
   */
  private settleAndApply(filePath: string, conversation: Conversation) {
    const pending = this._pendingReview.get(filePath);
    const finishing = conversation.status === 'in-review'
      && this._stateManager.getConversation(conversation.id)?.status === 'in-progress';

    if (finishing) {
      if (pending) {
        pending.conversation = conversation;
      } else {
        const timer = setTimeout(() => {
          const held = this._pendingReview.get(filePath);
          this._pendingReview.delete(filePath);
          if (held) this.applyConversation(held.conversation);
        }, REVIEW_SETTLE_MS);
        this._pendingReview.set(filePath, { conversation, timer });
      }
      return;
    }

    if (pending) {
      clearTimeout(pending.timer);
      this._pendingReview.delete(filePath);
    }
    this.applyConversation(conversation);
  }

  private applyConversation(conversation: Conversation) {
    this._summaryService.applyCached(conversation);
    this.linkFork(conversation);
    this._stateManager.updateConversation(conversation);

    // Kick off async summarization if not cached
    if (!this._summaryService.hasCached(conversation.id)) {
      this._summaryService.summarizeUncached([conversation], (id, summary) => {
        const existing = this._stateManager.getConversation(id);
        if (existing) {
          this._stateManager.updateConversation({
            ...existing,
            originalTitle: existing.originalTitle || existing.title,
            originalDescription: existing.originalDescription || existing.description,
            title: summary.title,
            description: summary.description,
            lastMessage: summary.lastMessage
          });
        }
      });
    }
  }

  private lineageNode(conv: Conversation): LineageNode | undefined {
    const facts = conv.filePath ? this._parser.lineageFacts(conv.filePath) : undefined;
    return facts && { id: conv.id, createdAt: conv.createdAt.toISOString(), facts };
  }

  /** Set forkedFrom on every fork in `conversations` whose parent is among them. */
  private linkForks(conversations: Conversation[]) {
    const nodes = conversations.map(c => this.lineageNode(c)).filter((n): n is LineageNode => !!n);
    const parents = resolveForkParents(nodes);
    for (const conv of conversations) {
      const parent = parents.get(conv.id);
      if (parent) conv.forkedFrom = parent;
      else delete conv.forkedFrom;
    }
  }

  /** Set forkedFrom on one updated fork, looking for its parent on the board. */
  private linkFork(conversation: Conversation) {
    if (!conversation.forkTitle) return;
    const others = this._stateManager.getConversations().filter(c => c.id !== conversation.id);
    const nodes = [conversation, ...others].map(c => this.lineageNode(c)).filter((n): n is LineageNode => !!n);
    // Keep an earlier link when the parent has dropped out of the parse cache
    const parent = resolveForkParents(nodes).get(conversation.id)
      ?? this._stateManager.getConversation(conversation.id)?.forkedFrom;
    if (parent) conversation.forkedFrom = parent;
  }

  private onFileDeleted(filePath: string) {
    this._parser.clearCache(filePath);
    const pending = this._pendingReview.get(filePath);
    if (pending) {
      clearTimeout(pending.timer);
      this._pendingReview.delete(filePath);
    }
    const conversationId = path.basename(filePath, '.jsonl');
    if (conversationId) {
      this._stateManager.removeConversation(conversationId);
    }
  }

  private isSubagentFile(filePath: string): boolean {
    return filePath.includes(`${path.sep}subagents${path.sep}`);
  }

  private isFromExcludedWorkspace(filePath: string): boolean {
    if (!this._excludedWorkspacePath) return false;
    const encodedExcluded = ClaudeCodeWatcher.encodeWorkspacePath(this._excludedWorkspacePath);
    return filePath.includes(`${path.sep}${encodedExcluded}${path.sep}`);
  }

  /** BUG2: Check whether a JSONL file belongs to one of the current workspace's
   *  project directories. When no workspace is open, allow all files (fallback). */
  private isFromCurrentWorkspace(filePath: string): boolean {
    const workspaceFolders = this._platform.getWorkspaceFolders();
    if (!workspaceFolders || workspaceFolders.length === 0) return true; // fallback: no workspace → allow all

    for (const folder of workspaceFolders) {
      if (this._excludedWorkspacePath && folder === this._excludedWorkspacePath) continue;
      const encodedPath = ClaudeCodeWatcher.encodeWorkspacePath(folder);
      if (filePath.includes(`${path.sep}${encodedPath}${path.sep}`)) return true;
    }
    return false;
  }

  private async scanForConversations(): Promise<Conversation[]> {
    const conversations: Conversation[] = [];
    const projectsPath = path.join(this._claudePath, 'projects');

    // Determine which project directories to scan
    const projectDirs = this.getProjectDirsToScan(projectsPath);
    console.log(`Claudine: Scanning ${projectDirs.length} project directories`);

    for (const projectDir of projectDirs) {
      try {
        const entries = fs.readdirSync(projectDir, { withFileTypes: true });

        for (const entry of entries) {
          // Only process top-level .jsonl files (session conversations)
          if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;

          const filePath = path.join(projectDir, entry.name);

          try {
            const conversation = await this._parser.parseFile(filePath);
            if (conversation) {
              conversations.push(conversation);
            }
          } catch (error) {
            console.error(`Claudine: Error parsing ${filePath}`, error);
          }
        }
      } catch (error) {
        console.error(`Claudine: Error reading directory ${projectDir}`, error);
      }
    }

    const codexConversations = await this.scanCodexForConversations();
    conversations.push(...codexConversations);

    // Apply cached summaries (instant, no API calls)
    for (const conv of conversations) {
      this._summaryService.applyCached(conv);
    }

    this.linkForks(conversations);

    // Merge with saved board state (for manual overrides like done/cancelled)
    await this.mergeSavedState(conversations);

    return conversations;
  }

  private async scanCodexForConversations(): Promise<Conversation[]> {
    const sessionsPath = path.join(this._codexPath, 'sessions');
    if (!fs.existsSync(sessionsPath)) return [];

    const conversations: Conversation[] = [];
    for (const filePath of this.collectJsonlFiles(sessionsPath)) {
      try {
        const conversation = await this._codexParser.parseFile(filePath);
        if (conversation && this.isConversationInCurrentWorkspace(conversation)) {
          conversations.push(conversation);
        }
      } catch (error) {
        console.error(`Claudine: Error parsing Codex session ${filePath}`, error);
      }
    }
    return conversations;
  }

  private collectJsonlFiles(rootPath: string): string[] {
    const files: string[] = [];
    const pending = [rootPath];
    while (pending.length > 0) {
      const current = pending.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const entryPath = path.join(current, entry.name);
        if (entry.isDirectory()) pending.push(entryPath);
        else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(entryPath);
      }
    }
    return files;
  }

  private getProjectDirsToScan(projectsPath: string): string[] {
    const dirs: string[] = [];

    try {
      if (!fs.existsSync(projectsPath)) {
        console.warn(`Claudine: Projects path does not exist: ${projectsPath}`);
        return dirs;
      }

      const workspaceFolders = this._platform.getWorkspaceFolders();

      if (workspaceFolders && workspaceFolders.length > 0) {
        // Only scan project directories that match the current workspace
        for (const folder of workspaceFolders) {
          // Skip the extension's own workspace when running in EDH
          if (this._excludedWorkspacePath && folder === this._excludedWorkspacePath) {
            console.log(`Claudine: Skipping extension dev workspace: ${folder}`);
            continue;
          }

          const encodedPath = ClaudeCodeWatcher.encodeWorkspacePath(folder);
          const projectDir = path.join(projectsPath, encodedPath);

          console.log(`Claudine: Workspace "${folder}" → encoded "${encodedPath}"`);

          if (fs.existsSync(projectDir)) {
            dirs.push(projectDir);
            console.log(`Claudine: Matched project dir: ${projectDir}`);
          } else {
            console.warn(`Claudine: No project dir found for workspace: ${projectDir}`);
          }
        }
      } else {
        // No workspace open — scan all projects as fallback
        console.log('Claudine: No workspace folders, scanning all projects');
        const entries = fs.readdirSync(projectsPath, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const exclusion = ClaudeCodeWatcher.isExcludedProjectDir(entry.name);
          if (exclusion.excluded) {
            console.log(`Claudine: Auto-excluding project dir "${entry.name}" — ${exclusion.reason}`);
            continue;
          }
          dirs.push(path.join(projectsPath, entry.name));
        }
      }
    } catch (error) {
      console.error('Claudine: Error listing project directories', error);
    }

    return dirs;
  }

  /**
   * Encode a workspace path the same way Claude Code does.
   * /Users/matthias/Development/foo → -Users-matthias-Development-foo
   * Claude Code replaces every character other than A-Z, a-z and 0-9, so
   * /Users/a/.claude/worktrees/x becomes -Users-a--claude-worktrees-x and
   * /home/a/my_repo becomes -home-a-my-repo. A name longer than 200
   * characters is cut to 200 and suffixed with a hash of the full path.
   */
  public static encodeWorkspacePath(workspacePath: string): string {
    const encoded = workspacePath.replace(/[^a-zA-Z0-9]/g, '-');
    if (encoded.length <= MAX_PROJECT_DIR_NAME_LENGTH) return encoded;
    let hash = 0;
    for (let i = 0; i < workspacePath.length; i++) {
      hash = ((hash << 5) - hash + workspacePath.charCodeAt(i)) | 0;
    }
    return `${encoded.slice(0, MAX_PROJECT_DIR_NAME_LENGTH)}-${Math.abs(hash).toString(36)}`;
  }

  // ── Project discovery & progressive scanning (standalone) ─────────

  /**
   * Decode an encoded project directory name back to a path approximation.
   * e.g. "-Users-matthias-Development-foo" → "/Users/matthias/Development/foo"
   */
  public static decodeProjectDirName(encodedName: string): string {
    return '/' + encodedName.replace(/^-/, '').replace(/-/g, '/');
  }

  /**
   * Check whether an encoded project directory name corresponds to an OS
   * temp/system directory that should be auto-excluded from scanning.
   */
  public static isExcludedProjectDir(encodedDirName: string): { excluded: boolean; reason?: string } {
    const decoded = ClaudeCodeWatcher.decodeProjectDirName(encodedDirName);
    for (const pattern of EXCLUDED_PATH_PATTERNS) {
      if (pattern.test(decoded)) {
        return { excluded: true, reason: `Temp/system path (${pattern.source})` };
      }
    }
    return { excluded: false };
  }

  /**
   * Quickly enumerate all project directories and count their .jsonl files
   * without parsing any of them. Returns a manifest suitable for the UI.
   */
  public discoverProjects(): ProjectManifestEntry[] {
    const projectsPath = path.join(this._claudePath, 'projects');
    if (!fs.existsSync(projectsPath)) return [];

    const entries = fs.readdirSync(projectsPath, { withFileTypes: true });
    const manifest: ProjectManifestEntry[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const exclusion = ClaudeCodeWatcher.isExcludedProjectDir(entry.name);
      const projectDir = path.join(projectsPath, entry.name);

      let fileCount = 0;
      try {
        const files = fs.readdirSync(projectDir, { withFileTypes: true });
        fileCount = files.filter(f => f.isFile() && f.name.endsWith('.jsonl')).length;
      } catch {
        // Skip unreadable dirs
      }

      if (fileCount === 0) continue;

      const decoded = ClaudeCodeWatcher.decodeProjectDirName(entry.name);
      const segments = decoded.split('/').filter(Boolean);
      const name = segments[segments.length - 1] || entry.name;

      manifest.push({
        encodedPath: entry.name,
        decodedPath: decoded,
        name,
        fileCount,
        enabled: !exclusion.excluded,
        autoExcluded: exclusion.excluded,
        excludeReason: exclusion.reason,
      });
    }

    return manifest;
  }

  /**
   * Scan enabled projects one at a time, emitting results after each project.
   * Yields to the event loop periodically to keep the server responsive.
   */
  public async scanProjectsProgressively(
    enabledProjects: ProjectManifestEntry[],
    onProgress: (progress: {
      scannedProjects: number;
      totalProjects: number;
      scannedFiles: number;
      totalFiles: number;
      currentProject: string;
    }) => void,
    onProjectScanned: (projectPath: string, conversations: Conversation[]) => void
  ): Promise<Conversation[]> {
    const projectsPath = path.join(this._claudePath, 'projects');
    const allConversations: Conversation[] = [];
    const totalProjects = enabledProjects.length;
    const totalFiles = enabledProjects.reduce((sum, p) => sum + p.fileCount, 0);
    let scannedProjects = 0;
    let scannedFiles = 0;

    for (const project of enabledProjects) {
      const projectDir = path.join(projectsPath, project.encodedPath);
      const projectConvs: Conversation[] = [];

      onProgress({ scannedProjects, totalProjects, scannedFiles, totalFiles, currentProject: project.name });

      try {
        const entries = fs.readdirSync(projectDir, { withFileTypes: true });

        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
          const filePath = path.join(projectDir, entry.name);

          try {
            const conversation = await this._parser.parseFile(filePath);
            if (conversation) {
              projectConvs.push(conversation);
            }
          } catch (error) {
            console.error(`Claudine: Error parsing ${filePath}`, error);
          }

          scannedFiles++;

          // Yield to the event loop every 50 files to keep the server responsive
          if (scannedFiles % 50 === 0) {
            await new Promise(resolve => setImmediate(resolve));
          }
        }
      } catch (error) {
        console.error(`Claudine: Error reading directory ${projectDir}`, error);
      }

      // Apply cached summaries
      for (const conv of projectConvs) {
        this._summaryService.applyCached(conv);
      }
      this.linkForks(projectConvs);

      allConversations.push(...projectConvs);
      scannedProjects++;

      onProjectScanned(project.decodedPath || project.name, projectConvs);
    }

    const codexConversations = await this.scanCodexForConversations();
    const codexByWorkspace = new Map<string, Conversation[]>();
    for (const conversation of codexConversations) {
      const workspace = conversation.workspacePath || 'Codex';
      const group = codexByWorkspace.get(workspace) || [];
      group.push(conversation);
      codexByWorkspace.set(workspace, group);
    }
    for (const [workspace, conversations] of codexByWorkspace) {
      allConversations.push(...conversations);
      onProjectScanned(workspace, conversations);
    }

    // Merge with saved board state
    await this.mergeSavedState(allConversations);

    onProgress({ scannedProjects: totalProjects, totalProjects, scannedFiles: totalFiles, totalFiles, currentProject: '' });

    return allConversations;
  }

  /**
   * Search JSONL conversation files for a query string.
   * Returns conversation IDs that contain the query (case-insensitive).
   */
  public searchConversations(query: string): string[] {
    if (!query.trim()) return [];

    const q = query.toLowerCase();
    const matchingIds: string[] = [];
    const projectsPath = path.join(this._claudePath, 'projects');
    const projectDirs = this.getProjectDirsToScan(projectsPath);

    for (const projectDir of projectDirs) {
      try {
        const entries = fs.readdirSync(projectDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
          const filePath = path.join(projectDir, entry.name);
          try {
            const content = fs.readFileSync(filePath, 'utf-8');
            if (content.toLowerCase().includes(q)) {
              matchingIds.push(path.basename(entry.name, '.jsonl'));
            }
          } catch {
            // skip unreadable files
          }
        }
      } catch {
        // skip unreadable dirs
      }
    }

    for (const filePath of this.collectJsonlFiles(path.join(this._codexPath, 'sessions'))) {
      try {
        const content = fs.readFileSync(filePath, 'utf-8');
        if (!content.toLowerCase().includes(q)) continue;
        const metadataLine = content.split('\n').find(line => line.includes('"session_meta"'));
        const metadata = metadataLine ? JSON.parse(metadataLine) : undefined;
        const id = metadata?.payload?.id || metadata?.payload?.session_id;
        if (typeof id === 'string') matchingIds.push(id);
      } catch {
        // skip unreadable or malformed Codex sessions
      }
    }

    return matchingIds;
  }

  /**
   * Generate icons for conversations that don't have one yet.
   * Checks for referenced images first, then falls back to AI generation.
   */
  private async generateIcons(conversations: Conversation[]): Promise<void> {
    const needsIcon = conversations.filter(c => !c.icon && !this._iconPending.has(c.id));
    if (needsIcon.length === 0) return;

    for (const conv of needsIcon) {
      this._iconPending.add(conv.id);

      try {
        let icon: string | undefined;

        // 1. Try using a referenced image from the conversation
        if (conv.referencedImage) {
          icon = this.readImageAsDataUri(conv.referencedImage);
        }

        // 2. Fall back to AI-generated icon
        if (!icon && this._imageGenerator) {
          icon = await this._imageGenerator.generateIcon(conv.id, conv.title, conv.description);
        }

        // 3. Fall back to deterministic placeholder pattern
        if (!icon && this._imageGenerator) {
          icon = this._imageGenerator.generatePlaceholderIcon(conv.id, conv.category);
        }

        if (icon) {
          this._stateManager.setConversationIcon(conv.id, icon);
        }
      } catch (error) {
        console.error(`Claudine: Error generating icon for ${conv.id}`, error);
      } finally {
        this._iconPending.delete(conv.id);
      }
    }
  }

  /**
   * Read an image file and return it as a data URI.
   * Returns undefined if the file doesn't exist or is too large (>512KB).
   */
  private readImageAsDataUri(filePath: string): string | undefined {
    try {
      if (!fs.existsSync(filePath)) return undefined;

      const stats = fs.statSync(filePath);
      if (stats.size > MAX_IMAGE_FILE_SIZE_BYTES) return undefined;

      const buffer = fs.readFileSync(filePath);
      const ext = path.extname(filePath).toLowerCase().replace('.', '');
      const mimeMap: Record<string, string> = {
        png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
        gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml'
      };
      const mime = mimeMap[ext] || 'image/png';
      return `data:${mime};base64,${buffer.toString('base64')}`;
    } catch {
      return undefined;
    }
  }

  private async mergeSavedState(conversations: Conversation[]) {
    const workspaceFolders = this._platform.getWorkspaceFolders();
    if (!workspaceFolders) return;

    for (const folder of workspaceFolders) {
      const statePath = path.join(folder, '.claudine', 'state.json');

      try {
        if (!fs.existsSync(statePath)) continue;

        const stateData = fs.readFileSync(statePath, 'utf-8');
        const state = JSON.parse(stateData);

        if (state.conversations) {
          for (const saved of state.conversations) {
            const existing = conversations.find(c => c.id === saved.id);
            if (existing) {
              // Preserve manual status overrides
              if (saved.status === 'done' || saved.status === 'cancelled' || saved.status === 'archived') {
                existing.status = saved.status;
              }
              // Parked holds only until the transcript gets a new message
              if (saved.status === 'parked' && existing.updatedAt.getTime() <= new Date(saved.updatedAt).getTime()) {
                existing.status = saved.status;
              }
              // Preserve previousStatus for active→inactive transitions
              if (saved.previousStatus) {
                existing.previousStatus = saved.previousStatus;
              }
              // Preserve generated icon
              if (saved.icon) {
                existing.icon = saved.icon;
              }
            }
          }
        }
      } catch {
        // .claudine state doesn't exist yet
      }
    }
  }
}
