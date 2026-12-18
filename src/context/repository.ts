import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { splitNul, type GitClient } from '../workspace/git.js';
import { readStatus } from '../workspace/repository.js';
import type { RepositoryRequest } from './profiles.js';
import { isSensitivePath } from './sanitize.js';
import type { ContextItem } from './types.js';

const CONVENTION_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'README.md',
  'CONTRIBUTING.md',
  '.github/copilot-instructions.md',
];

/**
 * Current repository state, fetched on demand (only what a role's profile
 * asks for) from Git and the working tree. Large material is listed or
 * pointed to rather than inlined: agents run in the worktree and can read
 * files themselves. Sensitive files are never read.
 */
export class RepositoryContextSource {
  constructor(
    private readonly git: GitClient,
    /** Absolute working tree root (e.g. the task worktree). */
    private readonly root: string,
    private readonly options: {
      maxTreeEntries?: number;
      maxFileBytes?: number;
      now?: () => Date;
    } = {},
  ) {}

  async load(requests: readonly RepositoryRequest[]): Promise<ContextItem[]> {
    const items: ContextItem[] = [];
    for (const request of new Set(requests)) {
      const item = await this.#load(request);
      if (item) items.push(item);
    }
    return items;
  }

  /** Inlines specific files (sensitive files and paths outside the root are refused). */
  async files(paths: readonly string[]): Promise<ContextItem[]> {
    const max = this.options.maxFileBytes ?? 64 * 1024;
    const items: ContextItem[] = [];
    for (const relative of paths) {
      const full = path.resolve(this.root, relative);
      const rel = path.relative(this.root, full).replace(/\\/g, '/');
      if (rel.startsWith('..') || path.isAbsolute(rel) || isSensitivePath(rel) || !existsSync(full))
        continue;
      const info = await stat(full);
      if (!info.isFile()) continue;
      const buffer = await readFile(full);
      if (buffer.subarray(0, 8000).includes(0)) continue; // binary
      const text = buffer.subarray(0, max).toString('utf8');
      items.push(
        this.#item(
          `repo:file:${rel}`,
          `file:${rel}`,
          `${rel}:\n${text}${buffer.length > max ? `\n… ${String(buffer.length - max)} more bytes …` : ''}`,
          {
            subject: `file:${rel}`,
            truncatable: true,
          },
        ),
      );
    }
    return items;
  }

  async #load(request: RepositoryRequest): Promise<ContextItem | undefined> {
    switch (request) {
      case 'head': {
        const branch = await this.git.run(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
          cwd: this.root,
          allowFailure: true,
        });
        const commit = await this.git.run(['rev-parse', '--verify', '--quiet', 'HEAD'], {
          cwd: this.root,
          allowFailure: true,
        });
        return this.#item(
          'repo:head',
          'git:HEAD',
          `Working directory: ${this.root}\nBranch: ${branch.exitCode === 0 ? branch.stdout.trim() : '(detached)'}\nCommit: ${commit.exitCode === 0 ? commit.stdout.trim() : '(none)'}`,
          { subject: 'repo:head', priority: 10 },
        );
      }
      case 'status': {
        const status = await readStatus(this.git, this.root);
        const list = (label: string, files: readonly string[]) =>
          files.length === 0
            ? []
            : [
                `${label} (${String(files.length)}):`,
                ...files.slice(0, 50).map((f) => `  ${f}`),
                ...(files.length > 50 ? [`  … ${String(files.length - 50)} more`] : []),
              ];
        const lines = [
          ...list('Staged', status.staged),
          ...list('Modified', status.unstaged),
          ...list('Untracked', status.untracked),
          ...list('Conflicted', status.conflicted),
        ];
        return this.#item(
          'repo:status',
          'git:status',
          lines.length === 0 ? 'Working tree clean.' : lines.join('\n'),
          {
            subject: 'repo:status',
            truncatable: true,
          },
        );
      }
      case 'tree': {
        const max = this.options.maxTreeEntries ?? 300;
        const files = splitNul(await this.git.output(['ls-files', '-z'], this.root)).filter(
          (f) => !isSensitivePath(f),
        );
        const shown = files.slice(0, max);
        return this.#item(
          'repo:tree',
          'git:ls-files',
          `${String(files.length)} tracked files${files.length > max ? ` (first ${String(max)})` : ''}:\n${shown.join('\n')}`,
          { subject: 'repo:tree', truncatable: true },
        );
      }
      case 'conventions': {
        const present = CONVENTION_FILES.filter((f) => existsSync(path.join(this.root, f)));
        if (present.length === 0) return undefined;
        return this.#item(
          'repo:conventions',
          'repository:convention-files',
          `Project convention files exist; read them from the working directory when relevant (not inlined): ${present.join(', ')}`,
          { subject: 'repo:conventions' },
        );
      }
    }
  }

  #item(
    id: string,
    source: string,
    content: string,
    extra: Partial<ContextItem> = {},
  ): ContextItem {
    return {
      id,
      category: 'repository',
      source,
      origin: 'repository',
      authority: 'current',
      observedAt: (this.options.now ?? (() => new Date()))().toISOString(),
      content,
      ...extra,
    };
  }
}
