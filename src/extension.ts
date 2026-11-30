import * as vscode from 'vscode';
import { ChangesProvider, type GitAPI, type ChangeNode, type Group } from './changes';
import { SNAPSHOT_SCHEME } from './snapshots';
import { safeFilePath } from './git';

interface GitExports { getAPI(version: 1): GitAPI }

export async function activate(context: vscode.ExtensionContext): Promise<{ provider: ChangesProvider }> {
  const extension = vscode.extensions.getExtension<GitExports>('vscode.git');
  if (!extension) throw new Error('Enable VS Code\'s built-in Git extension to use good-git.');
  const exports = await extension.activate();
  const provider = new ChangesProvider(exports.getAPI(1));
  const guard = (action: (node: ChangeNode) => Promise<unknown>) => async (node: ChangeNode) => {
    try { await action(node); } catch (error) { void vscode.window.showErrorMessage(`good-git: ${String(error)}`); }
  };
  context.subscriptions.push(
    provider,
    vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, provider.snapshots),
    vscode.commands.registerCommand('goodGit.refresh', () => provider.refresh(true)),
    vscode.commands.registerCommand('goodGit.viewAsTree', () => vscode.workspace.getConfiguration('goodGit').update('fileLayout', 'tree', vscode.ConfigurationTarget.Global)),
    vscode.commands.registerCommand('goodGit.viewAsList', () => vscode.workspace.getConfiguration('goodGit').update('fileLayout', 'list', vscode.ConfigurationTarget.Global)),
    vscode.commands.registerCommand('goodGit.openChange', guard(node => provider.openChange(node))),
    vscode.commands.registerCommand('goodGit.openFile', guard(async node => {
      if (node.kind === 'file' && node.workingFile) return vscode.window.showTextDocument(vscode.Uri.file(safeFilePath(node.root, node.workingFile)));
    })),
    vscode.commands.registerCommand('goodGit.openPullRequest', guard(async node => {
      if (node.kind === 'pr') return vscode.env.openExternal(vscode.Uri.parse(node.pr.url));
    })),
  );
  const sections: { id: string; group: Group }[] = [
    { id: 'goodGit.files', group: 'unstaged' },
    { id: 'goodGit.staged', group: 'staged' },
    { id: 'goodGit.branch', group: 'branch' },
    { id: 'goodGit.pullRequest', group: 'pr' },
    { id: 'goodGit.committed', group: 'committed' },
  ];
  for (const section of sections) {
    provider.setSectionFilter(section.group, context.workspaceState.get<string>(`${section.id}.filter`, 'all'));
    const view = vscode.window.createTreeView(section.id, {
      treeDataProvider: {
        onDidChangeTreeData: provider.onDidChangeTreeData,
        getTreeItem: node => provider.getTreeItem(node),
        getChildren: node => provider.getSectionChildren(section.group, node),
      },
      showCollapseAll: true,
    });
    const updateDescription = () => {
      const filter = provider.getSectionFilter(section.group);
      view.description = filter === 'all' ? undefined : `Filter: ${filterLabels[filter] ?? filter}`;
    };
    const filterLabels: Record<string, string> = section.group === 'committed'
      ? { all: 'All commits', pushed: 'Pushed', unpushed: 'Unpushed', unknown: 'Unknown push status' }
      : { all: 'All files', ...(section.group === 'unstaged' ? { tracked: 'Tracked', '?': 'Untracked', U: 'Conflicts' } : {}), A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed' };
    updateDescription();
    await vscode.commands.executeCommand('setContext', `${section.id}.activeFilter`, provider.getSectionFilter(section.group));
    context.subscriptions.push(view);
    for (const value of Object.keys(filterLabels)) {
      context.subscriptions.push(vscode.commands.registerCommand(`${section.id}.filter.${value}`, async () => {
        provider.setSectionFilter(section.group, value);
        updateDescription();
        await vscode.commands.executeCommand('setContext', `${section.id}.activeFilter`, value);
        await context.workspaceState.update(`${section.id}.filter`, value);
      }));
    }
  }
  await provider.refresh();
  return { provider };
}