import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface CodexExecutableOptions {
  extensionPaths?: string[];
  pathValue?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

/** Resolve Codex to an absolute path so a newly opened terminal need not inherit the host PATH. */
export function resolveCodexExecutable(options: CodexExecutableOptions = {}): string {
  const executableName = (options.platform || process.platform) === 'win32' ? 'codex.exe' : 'codex';
  const candidates: string[] = [];

  for (const directory of (options.pathValue ?? process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(directory, executableName));
  }

  const extensionPaths = [...(options.extensionPaths || [])];
  const homeDir = options.homeDir || os.homedir();
  for (const extensionsRoot of [
    path.join(homeDir, '.cursor', 'extensions'),
    path.join(homeDir, '.vscode', 'extensions'),
    path.join(homeDir, '.vscode-insiders', 'extensions'),
  ]) {
    try {
      for (const entry of fs.readdirSync(extensionsRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('openai.chatgpt-')) {
          extensionPaths.push(path.join(extensionsRoot, entry.name));
        }
      }
    } catch {
      // Editor extension root is optional.
    }
  }

  for (const extensionPath of extensionPaths) {
    const binRoot = path.join(extensionPath, 'bin');
    try {
      for (const target of fs.readdirSync(binRoot, { withFileTypes: true })) {
        if (target.isDirectory()) candidates.push(path.join(binRoot, target.name, executableName));
      }
    } catch {
      // Not an OpenAI extension layout we recognize.
    }
  }

  return candidates.find(candidate => fs.existsSync(candidate)) || 'codex';
}
