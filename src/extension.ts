import * as vscode from 'vscode';
import { ChangesProvider, type GitAPI, type ChangeNode, type Group } from './changes';
import { SNAPSHOT_SCHEME } from './snapshots';

interface GitExports {
  getAPI(version: 1): GitAPI;
}

export async function activate(context: vscode.ExtensionContext): Promise<{ provider: ChangesProvider }> {
  const extension = vscode.extensions.getExtension<GitExports>('vscode.git');
  if (!extension) throw new Error("Enable VS Code's built-in Git extension to use good-git.");
  const exports = await extension.activate();
  const provider = new ChangesProvider(exports.getAPI(1));
  const updateComparisonContext = () => {
    void vscode.commands.executeCommand(
      'setContext',
      'goodGit.branchComparisonActive',
      provider.hasActiveBranchComparison(),
    );
  };
  updateComparisonContext();
  const guard = (action: (node: ChangeNode) => Promise<unknown>) => async (node: ChangeNode) => {
    try {
      await action(node);
    } catch (error) {
      void vscode.window.showErrorMessage(`good-git: ${String(error)}`);
    }
  };
  context.subscriptions.push(
    provider,
    vscode.window.onDidChangeActiveTextEditor(updateComparisonContext),
    vscode.window.tabGroups.onDidChangeTabs(updateComparisonContext),
    vscode.window.tabGroups.onDidChangeTabGroups(updateComparisonContext),
    vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, provider.snapshots),
    vscode.commands.registerCommand('goodGit.refresh', () => provider.refresh(true)),
    vscode.commands.registerCommand(
      'goodGit.openChange',
      guard((node) => provider.openChange(node)),
    ),
    vscode.commands.registerCommand(
      'goodGit.openFile',
      guard((node) => provider.openFile(node)),
    ),
    vscode.commands.registerCommand(
      'goodGit.openComparison',
      guard((node) => provider.openComparison(node)),
    ),
    vscode.commands.registerCommand(
      'goodGit.compareWithBase',
      guard(() => provider.openBranchComparison()),
    ),
    vscode.commands.registerCommand(
      'goodGit.selectComparisonBase',
      guard((node) => provider.selectComparisonBase(node)),
    ),
    vscode.commands.registerCommand(
      'goodGit.changeComparisonTarget',
      guard(() => provider.changeComparisonTarget()),
    ),
    vscode.commands.registerCommand(
      'goodGit.openPullRequest',
      guard(async (node) => {
        if (node.kind === 'pr') return vscode.env.openExternal(vscode.Uri.parse(node.pr.url));
      }),
    ),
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
    const savedLayout = context.workspaceState.get<'list' | 'tree'>(`${section.id}.fileLayout`);
    if (savedLayout) provider.setSectionLayout(section.group, savedLayout);
    const layout = provider.getSectionLayout(section.group);
    const view = vscode.window.createTreeView(section.id, {
      treeDataProvider: {
        onDidChangeTreeData: provider.onDidChangeTreeData,
        getTreeItem: (node) => provider.getTreeItem(node, section.group),
        getChildren: (node) => provider.getSectionChildren(section.group, node),
      },
      dragAndDropController: provider,
      showCollapseAll: true,
      manageCheckboxStateManually: section.group === 'pr',
    });
    const updateDescription = () => {
      const filter = provider.getSectionFilter(section.group);
      view.description = filter === 'all' ? undefined : `Filter: ${filterLabels[filter] ?? filter}`;
    };
    const filterLabels: Record<string, string> =
      section.group === 'committed'
        ? {
            all: 'All commits',
            pushed: 'Pushed',
            unpushed: 'Unpushed',
            unknown: 'Unknown push status',
          }
        : {
            all: 'All files',
            ...(section.group === 'unstaged'
              ? {
                  tracked: 'Tracked',
                  '?': 'Untracked',
                  U: 'Conflicts',
                }
              : {}),
            A: 'Added',
            M: 'Modified',
            D: 'Deleted',
            R: 'Renamed',
            C: 'Copied',
            T: 'Type changed',
          };
    updateDescription();
    await vscode.commands.executeCommand(
      'setContext',
      `${section.id}.activeFilter`,
      provider.getSectionFilter(section.group),
    );
    await vscode.commands.executeCommand('setContext', `${section.id}.fileLayout`, layout);
    context.subscriptions.push(view);
    if (section.group === 'pr') {
      const setHideViewed = async (hide: boolean) => {
        provider.setHideViewed(hide);
        await vscode.commands.executeCommand('setContext', 'goodGit.pullRequest.hideViewed', hide);
        await context.workspaceState.update('goodGit.pullRequest.hideViewed', hide);
      };
      await setHideViewed(context.workspaceState.get<boolean>('goodGit.pullRequest.hideViewed', false));
      context.subscriptions.push(
        view.onDidChangeCheckboxState((event) => {
          void provider.setViewed(event.items).catch((error) => {
            void vscode.window.showErrorMessage(`good-git: ${String(error)}`);
          });
        }),
        vscode.commands.registerCommand('goodGit.pullRequest.hideViewed', () => setHideViewed(true)),
        vscode.commands.registerCommand('goodGit.pullRequest.showViewed', () => setHideViewed(false)),
      );
    }
    for (const nextLayout of ['tree', 'list'] as const) {
      const suffix = nextLayout === 'tree' ? 'viewAsTree' : 'viewAsList';
      context.subscriptions.push(
        vscode.commands.registerCommand(`${section.id}.${suffix}`, async () => {
          provider.setSectionLayout(section.group, nextLayout);
          await context.workspaceState.update(`${section.id}.fileLayout`, nextLayout);
          await vscode.commands.executeCommand('setContext', `${section.id}.fileLayout`, nextLayout);
        }),
      );
    }
    for (const value of Object.keys(filterLabels)) {
      context.subscriptions.push(
        vscode.commands.registerCommand(`${section.id}.filter.${value}`, async () => {
          provider.setSectionFilter(section.group, value);
          updateDescription();
          await vscode.commands.executeCommand('setContext', `${section.id}.activeFilter`, value);
          await context.workspaceState.update(`${section.id}.filter`, value);
        }),
      );
    }
  }
  await provider.refresh();
  return { provider };
}
