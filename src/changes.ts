import * as vscode from 'vscode';
import * as path from 'node:path';
import {
  branchFiles,
  git,
  parseDiff,
  workingChanges,
  recentCommits,
  commitFiles,
  safeFilePath,
  type ChangedFile,
  type Commit,
  type WorkingChanges,
} from './git';
import {
  currentPullRequest,
  pullRequestFiles,
  pullRequestReviewState,
  setPullRequestFileViewed,
  type PullRequest,
  type PullRequestReviewState,
} from './github';
import { workingComparison, revisionComparison, type Comparison } from './comparisons';
import { SNAPSHOT_SCHEME, SnapshotProvider } from './snapshots';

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

export class ChangesProvider
  implements vscode.TreeDataProvider<ChangeNode>, vscode.TreeDragAndDropController<ChangeNode>, vscode.Disposable
{
  readonly dragMimeTypes = ['text/uri-list'];
  readonly dropMimeTypes: string[] = [];
  private readonly changed = new vscode.EventEmitter<ChangeNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly repositories = new Map<string, RepositoryState>();
  private readonly watches = new Map<string, vscode.Disposable>();
  private readonly prCache = new Map<string, { branch: string; expires: number; pr?: PullRequest; error?: string }>();
  private readonly commitCache = new Map<string, Promise<{ parent?: string; files: ChangedFile[] }>>();
  private readonly prFilesCache = new Map<string, Promise<{ base: string; files: ChangedFile[] }>>();
  private readonly filters = new Map<Group, string>();
  private readonly layouts = new Map<Group, 'list' | 'tree'>();
  private readonly branchComparisons = new Map<
    string,
    { root: string; filePath: string; head: string; reference: string }
  >();
  private readonly prReviews = new Map<string, PullRequestReviewState>();
  private readonly prReviewRequests = new Map<string, { expires: number; pending: Promise<PullRequestReviewState> }>();
  private reviewUpdates: Promise<void> = Promise.resolve();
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
    private readonly lookupPullRequestFiles: typeof pullRequestFiles = pullRequestFiles,
    private readonly lookupReviewState: typeof pullRequestReviewState = pullRequestReviewState,
    private readonly updateViewedState: typeof setPullRequestFileViewed = setPullRequestFileViewed,
  ) {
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
    if (forcePr) this.prReviewRequests.clear();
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
      command: 'goodGit.openFile',
      title: 'Open File',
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

  async setComparisonBase(root: string, reference: string): Promise<void> {
    const state = this.repositories.get(root);
    if (!state?.head) throw new Error('No repository HEAD is available for comparison.');
    await branchFiles(root, state.head, reference);
    const config = vscode.workspace.getConfiguration('goodGit', vscode.Uri.file(root));
    const target =
      vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root)) && (vscode.workspace.workspaceFolders?.length ?? 0) > 1
        ? vscode.ConfigurationTarget.WorkspaceFolder
        : vscode.ConfigurationTarget.Workspace;
    await config.update('baseBranch', reference, target);
    await this.refresh();
  }

  async selectComparisonBase(node?: ChangeNode): Promise<void> {
    const roots = [...this.repositories.keys()];
    const root =
      node && 'root' in node
        ? node.root
        : roots.length === 1
          ? roots[0]
          : (
              await vscode.window.showQuickPick(
                roots.map((root) => ({ label: path.basename(root), description: root, root })),
                { title: 'Select Repository' },
              )
            )?.root;
    if (!root) return;
    const selected = await this.pickComparisonBase(root, 'Compare Against');
    if (selected) await this.setComparisonBase(root, selected);
  }

  private async pickComparisonBase(root: string, title: string, current?: string): Promise<string | undefined> {
    const references = (await git(root, ['for-each-ref', '--format=%(refname)', 'refs/heads/', 'refs/remotes/']))
      .trim()
      .split('\n')
      .filter((reference) => reference && !reference.endsWith('/HEAD'));
    const selected = await vscode.window.showQuickPick(
      references.map((reference) => ({
        label: reference.replace(/^refs\/(heads|remotes)\//, ''),
        description:
          reference === current
            ? 'Current target'
            : reference.startsWith('refs/remotes/')
              ? 'Remote branch'
              : 'Local branch',
        reference,
      })),
      { title, placeHolder: 'Select a base branch', matchOnDescription: true },
    );
    return selected?.reference;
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

  private reviewKey(root: string, pr: PullRequest): string {
    return JSON.stringify([root, pr.url, pr.base, pr.head]);
  }

  private loadReviewState(root: string, pr: PullRequest): Promise<PullRequestReviewState> {
    const key = this.reviewKey(root, pr);
    const cached = this.prReviewRequests.get(key);
    if (cached && cached.expires > Date.now()) return cached.pending;
    const pending = this.lookupReviewState(root, pr)
      .then((review) => {
        if (this.prReviewRequests.get(key)?.pending === pending) this.prReviews.set(key, review);
        return review;
      })
      .catch((error) => {
        if (this.prReviewRequests.get(key)?.pending === pending) this.prReviewRequests.delete(key);
        throw error;
      });
    this.prReviewRequests.set(key, { expires: Date.now() + 60_000, pending });
    return pending;
  }

  private isViewed(node: Extract<ChangeNode, { kind: 'file' }>): boolean {
    return (
      !!node.pullRequest &&
      !!this.prReviews.get(this.reviewKey(node.root, node.pullRequest))?.viewed.has(node.file.path)
    );
  }

  setViewed(items: readonly [ChangeNode, vscode.TreeItemCheckboxState][]): Promise<void> {
    const update = this.reviewUpdates
      .catch(() => undefined)
      .then(async () => {
        for (const [node, state] of items) {
          if (node.kind !== 'file' || !node.pullRequest) continue;
          const review = await this.loadReviewState(node.root, node.pullRequest);
          const viewed = state === vscode.TreeItemCheckboxState.Checked;
          await this.updateViewedState(node.root, node.pullRequest, review.id, node.file.path, viewed);
          if (viewed) review.viewed.add(node.file.path);
          else review.viewed.delete(node.file.path);
        }
      });
    this.reviewUpdates = update;
    return update.finally(() => this.changed.fire(undefined));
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
      const [result] = await Promise.all([
        pending.catch((error) => {
          this.prFilesCache.delete(key);
          throw error;
        }),
        this.loadReviewState(node.root, node.pr),
      ]);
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
    await vscode.window.showTextDocument(this.fileUri(node), options);
  }

  handleDrag(source: readonly ChangeNode[], dataTransfer: vscode.DataTransfer, token: vscode.CancellationToken): void {
    if (token.isCancellationRequested) return;
    const uris = source
      .filter((node): node is Extract<ChangeNode, { kind: 'file' }> => node.kind === 'file')
      .map((node) => this.fileUri(node).toString());
    if (uris.length) dataTransfer.set('text/uri-list', new vscode.DataTransferItem(uris.join('\r\n')));
  }

  private fileUri(node: Extract<ChangeNode, { kind: 'file' }>): vscode.Uri {
    return node.workingFile
      ? vscode.Uri.file(safeFilePath(node.root, node.workingFile))
      : this.snapshots.uri(
          node.root,
          node.comparison.right.revision === 'empty' ? node.comparison.left : node.comparison.right,
        );
  }

  async openBranchComparison(): Promise<void> {
    const active = this.activeComparisonFile();
    if (active) {
      await this.openBranchFileComparison(active.root, active.filePath);
      return;
    }
    const nodes = (
      await Promise.all(
        [...this.repositories.keys()].map((root) => this.getChildren({ kind: 'group', root, group: 'branch' })),
      )
    ).flat();
    const files = nodes.filter((node): node is Extract<ChangeNode, { kind: 'file' }> => node.kind === 'file');
    if (!files.length) {
      const error = nodes.find((node) => node.kind === 'message' && node.detail);
      if (error?.kind === 'message') throw new Error(error.detail);
      void vscode.window.showInformationMessage('good-git: No committed file changes against the base branch.');
      return;
    }
    const selected = (
      await vscode.window.showQuickPick(
        files.map((node) => ({
          label: node.file.path,
          description: `${path.basename(node.root)}  ${node.file.status}`,
          detail: node.comparison.title,
          node,
        })),
        {
          title: 'Compare with Base Branch',
          placeHolder: 'Choose a committed branch change',
          matchOnDescription: true,
        },
      )
    )?.node;
    if (selected) await this.openBranchFileComparison(selected.root, selected.file.path);
  }

  private activeBranchComparison() {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    return input instanceof vscode.TabInputTextDiff
      ? this.branchComparisons.get(JSON.stringify([input.original.toString(), input.modified.toString()]))
      : undefined;
  }

  hasActiveBranchComparison(): boolean {
    return !!this.activeBranchComparison();
  }

  async changeComparisonTarget(reference?: string): Promise<void> {
    const comparison = this.activeBranchComparison();
    if (!comparison) return;
    const selected =
      reference ?? (await this.pickComparisonBase(comparison.root, 'Change Comparison Target', comparison.reference));
    if (selected) await this.openBranchFileComparison(comparison.root, comparison.filePath, selected, comparison.head);
  }

  private activeComparisonFile(): { root: string; filePath: string } | undefined {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const uri =
      input instanceof vscode.TabInputTextDiff ? input.modified : vscode.window.activeTextEditor?.document.uri;
    if (!uri) return undefined;
    if (uri.scheme === SNAPSHOT_SCHEME) {
      try {
        const data = JSON.parse(uri.query) as { root?: unknown; path?: unknown };
        if (typeof data.root === 'string' && typeof data.path === 'string' && this.repositories.has(data.root)) {
          safeFilePath(data.root, data.path);
          return { root: data.root, filePath: data.path };
        }
      } catch {
        return undefined;
      }
    }
    if (uri.scheme !== 'file') return undefined;
    for (const root of [...this.repositories.keys()].sort((left, right) => right.length - left.length)) {
      const relative = path.relative(root, uri.fsPath);
      if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
        return { root, filePath: relative.split(path.sep).join('/') };
    }
    return undefined;
  }

  async openBranchFileComparison(root: string, filePath: string, reference?: string, head?: string): Promise<void> {
    safeFilePath(root, filePath);
    if (!this.repositories.has(root)) throw new Error('Comparison is not in an open repository.');
    head ??= (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim();
    const configuredBase = vscode.workspace
      .getConfiguration('goodGit', vscode.Uri.file(root))
      .get<string>('baseBranch', 'master');
    const result = await branchFiles(root, head, reference ?? configuredBase);
    const files = parseDiff(await git(root, ['diff', '--name-status', '-z', '-M', result.base, '--']));
    let file = files.find((file) => file.path === filePath);
    if (!file) {
      const exists = await git(root, ['cat-file', '-e', `${result.base}:${filePath}`]).then(
        () => true,
        () => false,
      );
      file = { path: filePath, status: exists ? 'M' : 'A' };
    }
    const comparison = revisionComparison(file, result.base, head, `Branch vs ${result.reference}`);
    const workingUri = vscode.Uri.file(safeFilePath(root, filePath));
    const exists =
      vscode.workspace.textDocuments.some(
        (document) => document.uri.toString() === workingUri.toString() && document.isDirty,
      ) ||
      (await vscode.workspace.fs.stat(workingUri).then(
        () => true,
        () => false,
      ));
    comparison.right = { revision: exists ? 'working' : 'empty', path: filePath };
    if (!exists && comparison.left.revision === 'empty') {
      void vscode.window.showInformationMessage('good-git: This file is not present in the base or working tree.');
      return;
    }
    const key = JSON.stringify([
      this.snapshots.uri(root, comparison.left).toString(),
      this.snapshots.uri(root, comparison.right).toString(),
    ]);
    this.branchComparisons.set(key, { root, filePath, head, reference: result.reference });
    await this.openComparison(this.fileNode(root, file, comparison));
  }

  async openComparison(node?: ChangeNode, viewColumn?: vscode.ViewColumn): Promise<void> {
    if (!node) return this.openBranchComparison();
    if (node.kind !== 'file') return;
    const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (activeTab?.isPreview && activeTab.input instanceof vscode.TabInputText)
      await vscode.commands.executeCommand('workbench.action.keepEditor');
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
