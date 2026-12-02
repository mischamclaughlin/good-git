import { execFile } from 'node:child_process';
import * as path from 'node:path';

export interface ChangedFile {
  path: string;
  originalPath?: string;
  status: string;
  conflict?: boolean;
}

export interface WorkingChanges {
  untracked: ChangedFile[];
  unstaged: ChangedFile[];
  staged: ChangedFile[];
}

export interface Commit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  date: string;
}

export function run(cwd: string, executable: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      {
        cwd,
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim() || error.message));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

export function git(cwd: string, args: string[]): Promise<string> {
  return run(cwd, 'git', ['--no-pager', ...args]);
}

export function parseStatus(output: string): WorkingChanges {
  const result: WorkingChanges = { untracked: [], unstaged: [], staged: [] };
  const tokens = output.split('\0');
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token) continue;
    const indexStatus = token[0]!;
    const workStatus = token[1]!;
    const filePath = token.slice(3);
    const renamed = /[RC]/.test(indexStatus + workStatus);
    const originalPath = renamed ? tokens[++index] : undefined;
    if (indexStatus === '?' && workStatus === '?') {
      result.untracked.push({ path: filePath, status: '?' });
      continue;
    }
    if (indexStatus === '!') continue;
    const conflict = ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(indexStatus + workStatus);
    if (conflict) {
      result.unstaged.push({ path: filePath, status: 'U', conflict: true });
      continue;
    }
    if (indexStatus !== ' ') {
      result.staged.push({ path: filePath, originalPath, status: indexStatus });
    }
    if (workStatus !== ' ') {
      result.unstaged.push({
        path: filePath,
        originalPath: /[RC]/.test(workStatus) ? originalPath : undefined,
        status: workStatus,
      });
    }
  }
  return result;
}

export function parseDiff(output: string): ChangedFile[] {
  const tokens = output.split('\0');
  const result: ChangedFile[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const status = tokens[index];
    if (!status) continue;
    const firstPath = tokens[++index];
    if (!firstPath) throw new Error('Missing path in Git diff output.');
    if (/^[RC]/.test(status)) {
      const nextPath = tokens[++index];
      if (!nextPath) throw new Error('Missing destination in Git rename output.');
      result.push({ status: status[0]!, originalPath: firstPath, path: nextPath });
    } else {
      result.push({ status: status[0]!, path: firstPath });
    }
  }
  return result;
}

export function safeFilePath(root: string, filePath: string): string {
  const resolved = path.resolve(root, filePath);
  const relative = path.relative(root, resolved);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Git file path must be inside the repository.');
  }
  return resolved;
}

export async function workingChanges(root: string): Promise<WorkingChanges> {
  return parseStatus(await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']));
}

export async function recentCommits(root: string, limit: number): Promise<Commit[]> {
  const output = await git(root, ['log', `-${limit}`, '-z', '--format=%H%x00%h%x00%s%x00%an%x00%aI']);
  const tokens = output.split('\0');
  const result: Commit[] = [];
  for (let index = 0; index + 4 < tokens.length; index += 5) {
    result.push({
      hash: tokens[index]!,
      shortHash: tokens[index + 1]!,
      subject: tokens[index + 2]!,
      author: tokens[index + 3]!,
      date: tokens[index + 4]!,
    });
  }
  return result;
}

export async function commitFiles(root: string, hash: string): Promise<{ parent?: string; files: ChangedFile[] }> {
  const lineage = (await git(root, ['rev-list', '--parents', '-n', '1', hash])).trim().split(' ');
  const parent = lineage[1];
  const args = parent
    ? ['diff', '--name-status', '-z', '-M', parent, hash, '--']
    : ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-z', '-M', hash, '--'];
  return { parent, files: parseDiff(await git(root, args)) };
}

export async function branchFiles(
  root: string,
  head: string,
  configuredBase?: string,
): Promise<{ base: string; reference: string; files: ChangedFile[] }> {
  const defaultBranch = await git(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).then(
    (value) => value.trim(),
    () => undefined,
  );
  const candidates = configuredBase
    ? [configuredBase]
    : [
        defaultBranch,
        'refs/remotes/origin/main',
        'refs/remotes/origin/master',
        'refs/heads/main',
        'refs/heads/master',
      ].filter((value): value is string => !!value);
  for (const reference of candidates) {
    const revision = await git(root, ['rev-parse', '--verify', '--end-of-options', `${reference}^{commit}`]).then(
      (value) => value.trim(),
      () => undefined,
    );
    if (!revision) continue;
    const base = (await git(root, ['merge-base', revision, head])).trim();
    return {
      base,
      reference,
      files: parseDiff(await git(root, ['diff', '--name-status', '-z', '-M', base, head, '--'])),
    };
  }
  throw new Error('No base branch found. Set goodGit.baseBranch to a local base-branch reference.');
}
