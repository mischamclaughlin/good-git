import * as vscode from 'vscode';
import * as path from 'node:path';
import {
  branchFiles,
  git,
  workingChanges,
  recentCommits,
  commitFiles,
  safeFilePath,
  type ChangedFile,
  type Commit,
  type WorkingChanges,
} from './git';
import { currentPullRequest, pullRequestFiles, type PullRequest } from './github';
import { workingComparison, revisionComparison, type Comparison } from './comparisons';
import { SnapshotProvider } from './snapshots';

export interface GitRepository {
  rootUri: vscode.Uri;
  state: { onDidChange: vscode.Event<void> };
}

export interface GitAPI {
  repositories: GitRepository[];
  onDidOpenRepository: vscode.Event<GitRepository>;
  onDidCloseRepository: vscode.Event<GitRepository>;
}

interface RepositoryState {
  branch: string;
  head?: string;
  upstream?: string;
  outgoing: Set<string>;
  changes: WorkingChanges;
  commits: Commit[];
  pr?: PullRequest;
  prError?: string;
  prLoading?: boolean;
  branchChanges?: Awaited<ReturnType<typeof branchFiles>>;
  branchError?: string;
  error?: string;
}

type WorkingGroup = 'untracked' | 'unstaged' | 'staged';
export type Group = 'unstaged' | 'staged' | 'branch' | 'pr' | 'committed';
export type ChangeNode =
  | { kind: 'repo'; root: string }
  | { kind: 'group'; root: string; group: Group }
  | {
      kind: 'commit';
      root: string;
      commit: Commit;
      outgoing: boolean;
      hasUpstream: boolean;
    }
  | { kind: 'pr'; root: string; pr: PullRequest }
  | {
      kind: 'folder';
      root: string;
      directory: string;
      children: ChangeNode[];
    }
  | {
      kind: 'file';
      root: string;
      file: ChangedFile;
      comparison: Comparison;
      workingFile?: string;
      pullRequest?: PullRequest;
    }
  | { kind: 'message'; label: string; detail?: string };

const GROUP_LABELS: Record<Group, string> = {
  unstaged: 'Unstaged',
  staged: 'Staged',
  branch: 'Branch Changes',
  pr: 'PR',
  committed: 'Commits',
};

export class ChangesProvider implements vscode.TreeDataProvider<ChangeNode>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<ChangeNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly repositories = new Map<string, RepositoryState>();
  private readonly watches = new Map<string, vscode.Disposable>();
  private readonly prCache = new Map<string, { branch: string; expires: number; pr?: PullRequest; error?: string }>();
  private readonly commitCache = new Map<string, Promise<{ parent?: string; files: ChangedFile[] }>>();
  private readonly prFilesCache = new Map<string, Promise<{ base: string; files: ChangedFile[] }>>();
  private readonly filters = new Map<Group, string>();
  private readonly layouts = new Map<Group, 'list' | 'tree'>();
  private readonly viewedFiles: Set<string>;
  private hideViewed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private refreshing?: Promise<void>;
  private queued = false;
  private forcePr = false;
  private disposed = false;
  private readonly subscriptions: vscode.Disposable[] = [];
  readonly snapshots = new SnapshotProvider((root) => this.repositories.has(root));

  constructor(
    private readonly api: GitAPI,
    private readonly lookupPullRequest: (
      root: string,
      branch: string,
    ) => Promise<PullRequest | undefined> = currentPullRequest,
    private readonly workspaceState?: vscode.Memento,
    private readonly lookupPullRequestFiles: typeof pullRequestFiles = pullRequestFiles,
  ) {
    this.viewedFiles = new Set(workspaceState?.get<string[]>('goodGit.viewedFiles', []) ?? []);
    this.subscriptions.push(
      api.onDidOpenRepository(() => this.schedule()),
      api.onDidCloseRepository(() => this.schedule()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.schedule()),
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (document.uri.scheme === 'file') this.schedule();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('goodGit.fileLayout')) this.changed.fire(undefined);
        else if (event.affectsConfiguration('goodGit')) void this.refresh(true);
      }),
    );
    const watcher = vscode.workspace.createFileSystemWatcher('**/*');
    const onFile = (uri: vscode.Uri) => {
      if (!uri.path.includes('/.git/') && !uri.path.includes('/node_modules/')) this.schedule();
    };
    this.subscriptions.push(
      watcher,
      watcher.onDidCreate(onFile),
      watcher.onDidChange(onFile),
      watcher.onDidDelete(onFile),
    );
  }

  private schedule(): void {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), 300);
  }

  async refresh(forcePr = false): Promise<void> {
    if (this.disposed) return;
    this.forcePr ||= forcePr;
    if (this.refreshing) {
      this.queued = true;
      return this.refreshing;
    }
    const force = this.forcePr;
    this.forcePr = false;
    this.refreshing = this.reload(force).finally(() => {
      this.refreshing = undefined;
      if (this.queued && !this.disposed) {
        this.queued = false;
        void this.refresh();
      }
    });
    return this.refreshing;
  }

  private async reload(forcePr: boolean): Promise<void> {
    if (!vscode.workspace.isTrusted) return;
    const roots = new Set(
      this.api.repositories.filter((repo) => repo.rootUri.scheme === 'file').map((repo) => repo.rootUri.fsPath),
    );
    if (roots.size === 0) {
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        if (folder.uri.scheme !== 'file') continue;
        try {
          roots.add((await git(folder.uri.fsPath, ['rev-parse', '--show-toplevel'])).trim());
        } catch {
          continue;
        }
      }
    }
    for (const [root, watcher] of this.watches) {
      if (!roots.has(root)) {
        watcher.dispose();
        this.watches.delete(root);
      }
    }
    for (const root of this.repositories.keys()) {
      if (!roots.has(root)) {
        this.repositories.delete(root);
        this.prCache.delete(root);
      }
    }
    for (const repo of this.api.repositories) {
      const root = repo.rootUri.fsPath;
      if (roots.has(root) && !this.watches.has(root))
        this.watches.set(
          root,
          repo.state.onDidChange(() => this.schedule()),
        );
    }
    await Promise.all([...roots].map((root) => this.reloadRepository(root, forcePr)));
    if (this.disposed) return;
    this.snapshots.refreshIndex();
    this.changed.fire(undefined);
  }

  private async reloadRepository(root: string, forcePr: boolean): Promise<void> {
    const state: RepositoryState = {
      branch: '',
      changes: { untracked: [], unstaged: [], staged: [] },
      commits: [],
      outgoing: new Set(),
    };
    try {
      const config = vscode.workspace.getConfiguration('goodGit', vscode.Uri.file(root));
      const limit = Math.max(1, Math.min(200, config.get<number>('historyLimit', 30)));
      const [changes, head, branch, upstream] = await Promise.all([
        workingChanges(root),
        git(root, ['rev-parse', '--verify', 'HEAD']).then(
          (value) => value.trim(),
          () => undefined,
        ),
        git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).then(
          (value) => value.trim(),
          () => 'Detached HEAD',
        ),
        git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']).then(
          (value) => value.trim(),
          () => undefined,
        ),
      ]);
      Object.assign(state, { changes, head, branch, upstream });
      if (head) {
        state.commits = await recentCommits(root, limit);
        if (upstream)
          state.outgoing = new Set(
            (await git(root, ['rev-list', 'HEAD', '--not', upstream, '--'])).trim().split('\n').filter(Boolean),
          );
        try {
          state.branchChanges = await branchFiles(root, head, config.get<string>('baseBranch') || undefined);
        } catch (error) {
          state.branchError = String(error);
        }
      }
      if (this.disposed) return;
      state.prLoading = config.get<boolean>('github.enabled', true) && branch !== 'Detached HEAD';
      this.repositories.set(root, state);
      this.changed.fire(undefined);
      if (config.get<boolean>('github.enabled', true) && branch !== 'Detached HEAD') {
        let cached = this.prCache.get(root);
        if (forcePr || !cached || cached.branch !== branch || cached.expires < Date.now()) {
          try {
            cached = {
              branch,
              expires: Date.now() + 60_000,
              pr: await this.lookupPullRequest(root, branch),
            };
          } catch (error) {
            cached = {
              branch,
              expires: Date.now() + 60_000,
              error: String(error),
            };
          }
          this.prCache.set(root, cached);
        }
        state.pr = cached.pr;
        state.prError = cached.error;
        state.prLoading = false;
      }
    } catch (error) {
      state.error = String(error);
    }
    if (!this.disposed) this.repositories.set(root, state);
  }

  getTreeItem(node: ChangeNode, group?: Group): vscode.TreeItem {
    if (node.kind === 'folder') {
      const item = new vscode.TreeItem(path.posix.basename(node.directory), vscode.TreeItemCollapsibleState.Expanded);
      item.resourceUri = vscode.Uri.file(safeFilePath(node.root, node.directory));
      item.iconPath = new vscode.ThemeIcon('folder');
      item.tooltip = node.directory;
      return item;
    }
    if (node.kind === 'message') {
      const item = new vscode.TreeItem(node.label);
      item.tooltip = node.detail;
      item.iconPath = new vscode.ThemeIcon(node.detail ? 'warning' : 'info');
      return item;
    }
    if (node.kind === 'repo') {
      const item = new vscode.TreeItem(path.basename(node.root), vscode.TreeItemCollapsibleState.Expanded);
      item.id = node.root;
      item.description = this.repositories.get(node.root)?.branch;
      item.tooltip = node.root;
      item.iconPath = new vscode.ThemeIcon('repo');
      return item;
    }
    if (node.kind === 'group') {
      const state = this.repositories.get(node.root);
      const isWorking = node.group === 'unstaged' || node.group === 'staged';
      const count = isWorking
        ? state?.changes[node.group as WorkingGroup].length
        : node.group === 'committed'
          ? state?.commits.length
          : undefined;
      const item = new vscode.TreeItem(
        GROUP_LABELS[node.group],
        isWorking ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `${node.root}:${node.group}`;
      item.description = count === undefined ? undefined : String(count);
      item.iconPath = new vscode.ThemeIcon(
        node.group === 'pr' ? 'git-pull-request' : node.group === 'committed' ? 'history' : 'diff',
      );
      if (node.group === 'pr' && state?.pr) item.description = `#${state.pr.number}`;
      if (node.group === 'pr' && state?.prError) item.description = 'Unavailable';
      return item;
    }
    if (node.kind === 'commit') {
      const item = new vscode.TreeItem(node.commit.subject, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `${node.root}:commit:${node.commit.hash}`;
      item.description = `${node.commit.shortHash}${node.hasUpstream ? (node.outgoing ? ' / unpushed' : ' / pushed') : ''}`;
      item.tooltip = `${node.commit.hash}\n${node.commit.author}\n${node.commit.date}\n${node.hasUpstream ? 'Push status uses the local upstream reference; fetch to update it.' : 'No upstream configured; push status is unknown.'}`;
      item.iconPath = new vscode.ThemeIcon('git-commit');
      return item;
    }
    if (node.kind === 'pr') {
      const item = new vscode.TreeItem(
        `#${node.pr.number} ${node.pr.title}`,
        vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `${node.root}:pr:${node.pr.number}`;
      item.contextValue = 'pullRequest';
      item.iconPath = new vscode.ThemeIcon('git-pull-request');
      item.tooltip = node.pr.url;
      return item;
    }
    const item = new vscode.TreeItem(path.basename(node.file.path));
    const layout = group
      ? this.getSectionLayout(group)
      : vscode.workspace.getConfiguration('goodGit').get<'list' | 'tree'>('fileLayout', 'list');
    const directory = layout === 'list' ? path.dirname(node.file.path) : '.';
    item.description = [directory === '.' ? '' : directory, node.file.status].filter(Boolean).join('  ');
    item.resourceUri = vscode.Uri.file(safeFilePath(node.root, node.file.path));
    item.contextValue = node.workingFile ? 'workingFile' : 'revisionFile';
    item.iconPath = new vscode.ThemeIcon(node.file.conflict ? 'warning' : 'file');
    item.tooltip = `${node.file.originalPath ? `${node.file.originalPath} -> ` : ''}${node.file.path}\n${node.comparison.title}`;
    if (node.pullRequest) {
      item.checkboxState = {
        state: this.isViewed(node) ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked,
        tooltip: this.isViewed(node) ? 'Mark as Not Viewed' : 'Mark as Viewed',
        accessibilityInformation: { label: 'Viewed' },
      };
    }
    item.command = {
      command: 'goodGit.openChange',
      title: 'Open File and Diff',
      arguments: [node],
    };
    return item;
  }

  async getSectionChildren(group: Group, node?: ChangeNode): Promise<ChangeNode[]> {
    if (node?.kind === 'folder') return node.children;
    if (node && node.kind !== 'repo')
      return this.layoutFiles(group, this.filterNodes(group, await this.getChildren(node)));
    const repositories = await this.getChildren();
    if (!node && repositories.length !== 1) return repositories;
    const repository = node ?? repositories[0];
    if (repository?.kind !== 'repo') return [];
    const groups = await this.getChildren(repository);
    const section = groups.find((child) => child.kind === 'group' && child.group === group);
    const children = section ? await this.getChildren(section) : groups.filter((child) => child.kind === 'message');
    return this.layoutFiles(
      group,
      this.filterNodes(
        group,
        children.filter((child) => child.kind !== 'message' || !!child.detail || group === 'pr'),
      ),
    );
  }

  getSectionLayout(group: Group): 'list' | 'tree' {
    return (
      this.layouts.get(group) ?? vscode.workspace.getConfiguration('goodGit').get<'list' | 'tree'>('fileLayout', 'list')
    );
  }

  setSectionLayout(group: Group, layout: 'list' | 'tree'): void {
    this.layouts.set(group, layout);
    this.changed.fire(undefined);
  }

  getSectionFilter(group: Group): string {
    return this.filters.get(group) ?? 'all';
  }

  setSectionFilter(group: Group, filter: string): void {
    this.filters.set(group, filter);
    this.changed.fire(undefined);
  }

  setHideViewed(hide: boolean): void {
    this.hideViewed = hide;
    this.changed.fire(undefined);
  }

  private viewedKey(node: Extract<ChangeNode, { kind: 'file' }>): string {
    return JSON.stringify([
      node.root,
      node.pullRequest?.url,
      node.pullRequest?.base,
      node.pullRequest?.head,
      node.file.path,
    ]);
  }

  private isViewed(node: Extract<ChangeNode, { kind: 'file' }>): boolean {
    return !!node.pullRequest && this.viewedFiles.has(this.viewedKey(node));
  }

  async setViewed(items: readonly [ChangeNode, vscode.TreeItemCheckboxState][]): Promise<void> {
    for (const [node, state] of items) {
      if (node.kind !== 'file' || !node.pullRequest) continue;
      const key = this.viewedKey(node);
      if (state === vscode.TreeItemCheckboxState.Checked) this.viewedFiles.add(key);
      else this.viewedFiles.delete(key);
    }
    this.changed.fire(undefined);
    await this.workspaceState?.update('goodGit.viewedFiles', [...this.viewedFiles]);
  }

  private filterNodes(group: Group, nodes: ChangeNode[]): ChangeNode[] {
    if (group === 'pr' && this.hideViewed) nodes = nodes.filter((node) => node.kind !== 'file' || !this.isViewed(node));
    const filter = this.getSectionFilter(group);
    if (filter === 'all') return nodes;
    return nodes.filter((node) => {
      if (node.kind === 'commit')
        return filter === 'unknown'
          ? !node.hasUpstream
          : node.hasUpstream && (filter === 'unpushed' ? node.outgoing : !node.outgoing);
      if (group === 'committed') return true;
      if (node.kind !== 'file') return true;
      return filter === 'tracked' ? node.file.status !== '?' : node.file.status === filter;
    });
  }

  private layoutFiles(group: Group, nodes: ChangeNode[]): ChangeNode[] {
    if (this.getSectionLayout(group) !== 'tree') return nodes;
    const result: ChangeNode[] = [];
    const folders = new Map<string, Extract<ChangeNode, { kind: 'folder' }>>();
    for (const node of nodes) {
      if (node.kind !== 'file') {
        result.push(node);
        continue;
      }
      const segments = node.file.path.split('/');
      segments.pop();
      let children = result;
      let directory = '';
      for (const segment of segments) {
        directory = directory ? `${directory}/${segment}` : segment;
        let folder = folders.get(directory);
        if (!folder) {
          folder = {
            kind: 'folder',
            root: node.root,
            directory,
            children: [],
          };
          folders.set(directory, folder);
          children.push(folder);
        }
        children = folder.children;
      }
      children.push(node);
    }
    const sort = (children: ChangeNode[]): void => {
      children.sort(
        (left, right) =>
          Number(right.kind === 'folder') - Number(left.kind === 'folder') ||
          (left.kind === 'folder' ? left.directory : left.kind === 'file' ? left.file.path : '').localeCompare(
            right.kind === 'folder' ? right.directory : right.kind === 'file' ? right.file.path : '',
          ),
      );
      for (const child of children) if (child.kind === 'folder') sort(child.children);
    };
    if (nodes.some((node) => node.kind === 'file')) sort(result);
    return result;
  }

  async getChildren(node?: ChangeNode): Promise<ChangeNode[]> {
    if (!node) return [...this.repositories.keys()].sort().map((root) => ({ kind: 'repo', root }));
    if (node.kind === 'folder') return node.children;
    if (node.kind === 'message' || node.kind === 'file') return [];
    const state = this.repositories.get(node.root);
    if (!state) return [];
    if (state.error)
      return [
        {
          kind: 'message',
          label: 'Unable to read repository',
          detail: state.error,
        },
      ];
    if (node.kind === 'repo') {
      return (['unstaged', 'staged', 'branch', 'pr', 'committed'] as Group[])
        .filter(
          (group) =>
            group !== 'pr' ||
            vscode.workspace
              .getConfiguration('goodGit', vscode.Uri.file(node.root))
              .get<boolean>('github.enabled', true),
        )
        .map((group) => ({ kind: 'group', root: node.root, group }));
    }
    if (node.kind === 'group') {
      if (node.group === 'branch') {
        if (state.branchError)
          return [
            {
              kind: 'message',
              label: 'Base branch unavailable',
              detail: state.branchError,
            },
          ];
        if (!state.branchChanges || !state.head) return [];
        const { base, reference, files } = state.branchChanges;
        const head = state.head;
        return files.map((file) =>
          this.fileNode(node.root, file, revisionComparison(file, base, head, `Branch vs ${reference}`)),
        );
      }
      if (node.group === 'committed')
        return state.commits.length
          ? state.commits.map((commit) => ({
              kind: 'commit',
              root: node.root,
              commit,
              outgoing: state.outgoing.has(commit.hash),
              hasUpstream: !!state.upstream,
            }))
          : [{ kind: 'message', label: 'No commits yet' }];
      if (node.group === 'pr') {
        if (state.prLoading)
          return [
            {
              kind: 'message',
              label: 'Checking for an open PR...',
            },
          ];
        if (state.branch === 'Detached HEAD')
          return [
            {
              kind: 'message',
              label: 'Check out a branch to find its PR',
            },
          ];
        return state.pr
          ? [{ kind: 'pr', root: node.root, pr: state.pr }]
          : [
              {
                kind: 'message',
                label: state.prError ? 'GitHub PR unavailable' : `No open PR for ${state.branch}`,
                detail: state.prError
                  ? `${state.prError}\nCheck gh auth status in this repository's terminal, then refresh.`
                  : undefined,
              },
            ];
      }
      const group = node.group;
      const files = state.changes[group].map((file) =>
        this.fileNode(node.root, file, workingComparison(file, group, state.head)),
      );
      if (group === 'unstaged')
        files.push(
          ...state.changes.untracked.map((file) =>
            this.fileNode(node.root, file, workingComparison(file, 'untracked', state.head)),
          ),
        );
      return files;
    }
    try {
      if (node.kind === 'commit') {
        const key = `${node.root}:${node.commit.hash}`;
        let pending = this.commitCache.get(key);
        if (!pending) {
          pending = commitFiles(node.root, node.commit.hash);
          this.commitCache.set(key, pending);
        }
        const result = await pending.catch((error) => {
          this.commitCache.delete(key);
          throw error;
        });
        return result.files.map((file) =>
          this.fileNode(
            node.root,
            file,
            revisionComparison(file, result.parent, node.commit.hash, node.commit.shortHash),
          ),
        );
      }
      const key = `${node.root}:${node.pr.number}:${node.pr.base}:${node.pr.head}`;
      let pending = this.prFilesCache.get(key);
      if (!pending) {
        pending = this.lookupPullRequestFiles(node.root, node.pr);
        this.prFilesCache.set(key, pending);
      }
      const result = await pending.catch((error) => {
        this.prFilesCache.delete(key);
        throw error;
      });
      return result.files.map((file) => ({
        ...this.fileNode(
          node.root,
          file,
          revisionComparison(file, result.base, node.pr.head, `PR #${node.pr.number}`, node.pr.remote),
        ),
        pullRequest: node.pr,
      }));
    } catch (error) {
      return [
        {
          kind: 'message',
          label: 'Unable to load changed files',
          detail: String(error),
        },
      ];
    }
  }

  private fileNode(root: string, file: ChangedFile, comparison: Comparison): ChangeNode {
    safeFilePath(root, file.path);
    if (file.originalPath) safeFilePath(root, file.originalPath);
    const current = this.repositories.get(root);
    const isWorkingGroup = comparison.right.revision === 'working' || comparison.right.revision === 'index';
    const deleted =
      current?.changes.staged.some((change) => change.path === file.path && change.status === 'D') ||
      current?.changes.unstaged.some((change) => change.path === file.path && change.status === 'D');
    return {
      kind: 'file',
      root,
      file,
      comparison,
      workingFile: isWorkingGroup && !deleted && file.status !== 'D' ? file.path : undefined,
    };
  }

  async openChange(node: ChangeNode): Promise<void> {
    if (node.kind !== 'file') return;
    await this.openFile(node, {
      viewColumn: vscode.ViewColumn.One,
      preview: true,
      preserveFocus: true,
    });
    await this.openComparison(node, vscode.ViewColumn.Two);
  }

  async openFile(node: ChangeNode, options: vscode.TextDocumentShowOptions = { preview: true }): Promise<void> {
    if (node.kind !== 'file') return;
    const document = node.workingFile
      ? vscode.Uri.file(safeFilePath(node.root, node.workingFile))
      : this.snapshots.uri(
          node.root,
          node.comparison.right.revision === 'empty' ? node.comparison.left : node.comparison.right,
        );
    await vscode.window.showTextDocument(document, options);
  }

  async openComparison(node: ChangeNode, viewColumn?: vscode.ViewColumn): Promise<void> {
    if (node.kind !== 'file') return;
    const left = this.snapshots.uri(node.root, node.comparison.left);
    const right = this.snapshots.uri(node.root, node.comparison.right);
    const options = viewColumn ? { viewColumn, preview: true } : undefined;
    await vscode.commands.executeCommand('vscode.diff', left, right, node.comparison.title, options);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    for (const disposable of [...this.subscriptions, ...this.watches.values()]) disposable.dispose();
    this.snapshots.dispose();
    this.changed.dispose();
  }
}
