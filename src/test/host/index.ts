import * as vscode from 'vscode';
import * as assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { ChangesProvider, type ChangeNode, type GitRepository } from '../../changes';
import { git } from '../../git';

function fileNamed(nodes: ChangeNode[], name: string): Extract<ChangeNode, { kind: 'file' }> {
  const node = nodes.find((node) => node.kind === 'file' && node.file.path === name);
  assert.ok(node && node.kind === 'file', `Expected changed file ${name}`);
  return node;
}

export async function run(): Promise<void> {
  const root = process.env.GOOD_GIT_TEST_ROOT;
  assert.ok(root);
  const gitExtension = vscode.extensions.getExtension<{
    getAPI(version: 1): {
      openRepository(uri: vscode.Uri): Promise<unknown>;
    };
  }>('vscode.git');
  assert.ok(gitExtension);
  await (await gitExtension.activate()).getAPI(1).openRepository(vscode.Uri.file(root));
  const extension = vscode.extensions.getExtension<{
    provider: ChangesProvider;
  }>('local.good-git');
  assert.ok(extension);
  const { provider } = await extension.activate();
  await provider.refresh();
  await vscode.commands.executeCommand('workbench.view.extension.goodGit');
  const roots = await provider.getChildren();
  const repo = roots.find((node) => node.kind === 'repo' && node.root === root);
  assert.ok(repo);
  const groups = await provider.getChildren(repo);
  assert.equal(groups.length, 4);
  const group = (name: string) => {
    const node = groups.find((node) => node.kind === 'group' && node.group === name);
    assert.ok(node);
    return node;
  };
  const unstaged = await provider.getChildren(group('unstaged'));
  const tracked = fileNamed(unstaged, 'tracked.txt');
  const sectionFiles = await provider.getSectionChildren('unstaged');
  assert.ok(sectionFiles.every((node) => node.kind === 'file'));
  assert.equal(fileNamed(sectionFiles, 'tracked.txt').comparison.title, tracked.comparison.title);
  assert.equal(provider.getTreeItem(tracked).iconPath instanceof vscode.ThemeIcon, true);
  assert.equal((provider.getTreeItem(tracked).iconPath as vscode.ThemeIcon).id, 'file');
  assert.equal(provider.getTreeItem(tracked).description, 'M');
  assert.equal((await provider.getSectionChildren('staged', repo)).length, 1);
  assert.deepEqual(await provider.getSectionChildren('pr'), []);
  console.log('PASS: section views flatten single repositories and retain native file icons');
  await vscode.commands.executeCommand('goodGit.files.viewAsTree');
  assert.equal(provider.getSectionLayout('unstaged'), 'tree');
  assert.equal(provider.getSectionLayout('staged'), 'list');
  const tree = await provider.getSectionChildren('unstaged');
  const source = tree.find((node) => node.kind === 'folder' && node.directory === 'src');
  assert.ok(source);
  const sourceChildren = await provider.getSectionChildren('unstaged', source);
  assert.equal(sourceChildren[0]?.kind, 'folder');
  const nested = sourceChildren.find((node) => node.kind === 'folder' && node.directory === 'src/nested');
  assert.ok(nested);
  const nestedFile = fileNamed(await provider.getSectionChildren('unstaged', nested), 'src/nested/example.txt');
  assert.equal(provider.getTreeItem(nestedFile, 'unstaged').description, '?');
  assert.ok(provider.getTreeItem(nestedFile, 'unstaged').command);
  fileNamed(sourceChildren, 'src/sibling.txt');
  await vscode.commands.executeCommand('goodGit.files.viewAsList');
  const list = await provider.getSectionChildren('unstaged');
  assert.ok(list.every((node) => node.kind === 'file'));
  assert.equal(
    provider.getTreeItem(fileNamed(list, 'src/nested/example.txt'), 'unstaged').description,
    'src/nested  ?',
  );
  await vscode.commands.executeCommand('goodGit.refresh');
  const manifest = extension.packageJSON.contributes;
  assert.equal(manifest.viewsWelcome, undefined);
  assert.ok(manifest.menus['view/title'].some((entry: { command: string }) => entry.command === 'goodGit.refresh'));
  assert.ok(
    !manifest.menus['view/title'].some((entry: { command: string }) => entry.command === 'goodGit.compareWithBase'),
  );
  assert.ok(
    manifest.menus['view/title'].some(
      (entry: { command: string; when: string }) =>
        entry.command === 'goodGit.selectComparisonBase' && entry.when === 'view == goodGit.branch',
    ),
  );
  assert.ok(
    manifest.menus['view/title'].some((entry: { command: string }) => entry.command === 'goodGit.staged.viewAsTree'),
  );
  console.log('PASS: independent tree/list commands, nested folders, refresh, and no empty-section buttons');
  const left = await vscode.workspace.openTextDocument(provider.snapshots.uri(root, tracked.comparison.left));
  const right = await vscode.workspace.openTextDocument(provider.snapshots.uri(root, tracked.comparison.right));
  assert.equal(left.getText(), 'staged\n');
  assert.equal(right.getText(), 'working\n');
  const defaultCommand = provider.getTreeItem(tracked).command;
  assert.ok(defaultCommand);
  assert.equal(defaultCommand.command, 'goodGit.openFile');
  const diffsBefore = vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .filter((tab) => tab.input instanceof vscode.TabInputTextDiff).length;
  await vscode.commands.executeCommand(defaultCommand.command, ...(defaultCommand.arguments ?? []));
  const defaultTab = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(defaultTab instanceof vscode.TabInputText);
  assert.equal(defaultTab.uri.fsPath, path.join(root, 'tracked.txt'));
  assert.equal(
    vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .filter((tab) => tab.input instanceof vscode.TabInputTextDiff).length,
    diffsBefore,
  );
  console.log('PASS: clicking a file row opens only the file without creating a diff');
  assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab?.isPreview, true);
  await vscode.commands.executeCommand('goodGit.openComparison', tracked);
  assert.ok(vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff);
  const preservedFile = vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .find((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === path.join(root, 'tracked.txt'));
  assert.ok(preservedFile);
  assert.equal(preservedFile.isPreview, false);
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  const returnedFile = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(returnedFile instanceof vscode.TabInputText);
  assert.equal(returnedFile.uri.fsPath, path.join(root, 'tracked.txt'));
  console.log('PASS: closing a comparison preserves and returns to the original preview file');
  await vscode.commands.executeCommand('goodGit.openChange', tracked);
  const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs);
  assert.ok(
    tabs.some(
      (tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === path.join(root, 'tracked.txt'),
    ),
  );
  const diff = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(diff instanceof vscode.TabInputTextDiff);
  assert.equal(diff.original.toString(), left.uri.toString());
  assert.equal(diff.modified.toString(), right.uri.toString());
  console.log('PASS: native view, working file editor, and index-to-working diff');

  await vscode.commands.executeCommand('goodGit.openFile', tracked);
  const workingFileTab = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(workingFileTab instanceof vscode.TabInputText);
  assert.equal(workingFileTab.uri.fsPath, path.join(root, 'tracked.txt'));
  await vscode.commands.executeCommand('goodGit.openComparison', tracked);
  const comparisonOnly = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(comparisonOnly instanceof vscode.TabInputTextDiff);
  assert.equal(comparisonOnly.original.toString(), left.uri.toString());
  assert.equal(comparisonOnly.modified.toString(), right.uri.toString());
  console.log('PASS: file-only and comparison-only row actions');

  const staged = fileNamed(await provider.getChildren(group('staged')), 'tracked.txt');
  assert.equal(
    (await vscode.workspace.openTextDocument(provider.snapshots.uri(root, staged.comparison.left))).getText(),
    'committed\n',
  );
  assert.equal(
    (await vscode.workspace.openTextDocument(provider.snapshots.uri(root, staged.comparison.right))).getText(),
    'staged\n',
  );
  const untracked = fileNamed(await provider.getChildren(group('unstaged')), 'untracked.txt');
  assert.equal(
    await provider.snapshots.provideTextDocumentContent(provider.snapshots.uri(root, untracked.comparison.left)),
    '',
  );
  const deleted = fileNamed(unstaged, 'deleted.txt');
  await vscode.commands.executeCommand('goodGit.openChange', deleted);
  const deletedDiff = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(deletedDiff instanceof vscode.TabInputTextDiff);
  assert.equal((await vscode.workspace.openTextDocument(deletedDiff.original)).getText(), 'delete me\n');
  assert.equal((await vscode.workspace.openTextDocument(deletedDiff.modified)).getText(), '');
  console.log('PASS: staged, untracked, and deleted file snapshots');

  const dragCommits = await provider.getChildren(group('committed'));
  const dragCommit = dragCommits.find((node) => node.kind === 'commit');
  assert.ok(dragCommit);
  const historical = fileNamed(await provider.getChildren(dragCommit), 'renamed.txt');
  const dragToken = new vscode.CancellationTokenSource();
  try {
    assert.deepEqual(provider.dragMimeTypes, ['text/uri-list']);
    assert.deepEqual(provider.dropMimeTypes, []);
    const transfer = new vscode.DataTransfer();
    provider.handleDrag([repo, tracked, untracked, deleted, historical], transfer, dragToken.token);
    const payload = transfer.get('text/uri-list');
    assert.ok(payload);
    const uris = (await payload.asString()).split('\r\n').map((value) => vscode.Uri.parse(value));
    assert.deepEqual(
      uris.map((uri) => uri.toString()),
      [
        vscode.Uri.file(path.join(root, 'tracked.txt')).toString(),
        vscode.Uri.file(path.join(root, 'untracked.txt')).toString(),
        provider.snapshots.uri(root, deleted.comparison.left).toString(),
        provider.snapshots.uri(root, historical.comparison.right).toString(),
      ],
    );
    assert.deepEqual(
      await Promise.all(uris.map(async (uri) => (await vscode.workspace.openTextDocument(uri)).getText())),
      ['working\n', 'new\n', 'delete me\n', 'rename me\n'],
    );
    const emptyTransfer = new vscode.DataTransfer();
    provider.handleDrag(
      [repo, group('unstaged'), { kind: 'message', label: 'No files' }],
      emptyTransfer,
      dragToken.token,
    );
    assert.equal(emptyTransfer.get('text/uri-list'), undefined);
    dragToken.cancel();
    const cancelledTransfer = new vscode.DataTransfer();
    provider.handleDrag([tracked], cancelledTransfer, dragToken.token);
    assert.equal(cancelledTransfer.get('text/uri-list'), undefined);
  } finally {
    dragToken.dispose();
  }
  console.log('PASS: file drags expose working and historical editor URIs and ignore non-files and cancellation');

  const contributions = extension.packageJSON.contributes;
  assert.ok(
    contributions.menus['view/title'].some((entry: { submenu?: string }) => entry.submenu === 'goodGit.filters'),
  );
  const registeredCommands = await vscode.commands.getCommands(true);
  for (const command of ['goodGit.pullRequest.hideViewed', 'goodGit.pullRequest.showViewed']) {
    assert.ok(registeredCommands.includes(command));
    assert.ok(
      contributions.menus['view/title'].some(
        (entry: { command: string; when: string }) =>
          entry.command === command && entry.when.includes('view == goodGit.pullRequest'),
      ),
    );
    await vscode.commands.executeCommand(command);
  }
  assert.ok(registeredCommands.includes('goodGit.openFile'));
  assert.ok(registeredCommands.includes('goodGit.openComparison'));
  assert.ok(registeredCommands.includes('goodGit.compareWithBase'));
  assert.ok(registeredCommands.includes('goodGit.changeComparisonTarget'));
  assert.ok(
    contributions.menus['editor/title'].some(
      (entry: { command: string; when: string }) =>
        entry.command === 'goodGit.changeComparisonTarget' && entry.when.includes('goodGit.branchComparisonActive'),
    ),
  );
  assert.ok(
    contributions.keybindings.some(
      (entry: { command: string; key: string; mac: string }) =>
        entry.command === 'goodGit.compareWithBase' && entry.key === 'ctrl+k ctrl+g' && entry.mac === 'cmd+k cmd+g',
    ),
  );
  assert.ok(
    contributions.keybindings.some(
      (entry: { command: string; key: string; mac: string; when: string }) =>
        entry.command === 'workbench.action.closeActiveEditor' &&
        entry.mac === 'cmd+k cmd+g' &&
        entry.key === 'ctrl+k ctrl+g' &&
        entry.when === 'isInDiffEditor && goodGit.branchComparisonActive',
    ),
  );
  assert.ok(
    contributions.menus['view/item/context'].some(
      (entry: { command: string; group: string }) =>
        entry.command === 'goodGit.openChange' && entry.group === 'inline@2',
    ),
  );
  assert.ok(
    contributions.menus['view/item/context'].some(
      (entry: { command: string; group: string }) =>
        entry.command === 'goodGit.openComparison' && entry.group === 'inline@1',
    ),
  );
  assert.ok(
    !contributions.menus['view/item/context'].some(
      (entry: { command: string }) => entry.command === 'goodGit.openFile',
    ),
  );
  assert.equal(
    contributions.commands.find((entry: { command: string }) => entry.command === 'goodGit.openChange').icon,
    '$(open-preview)',
  );
  for (const entry of contributions.menus['goodGit.filters'] as {
    command: string;
    when: string;
  }[]) {
    assert.ok(registeredCommands.includes(entry.command), `Missing filter handler: ${entry.command}`);
    const command = contributions.commands.find(
      (candidate: { command: string }) => candidate.command === entry.command,
    );
    assert.ok(command?.toggled, `Missing active-filter checkmark: ${entry.command}`);
    assert.ok(
      contributions.menus.commandPalette.some(
        (candidate: { command: string; when: string }) =>
          candidate.command === entry.command && candidate.when === 'false',
      ),
    );
  }
  await vscode.commands.executeCommand('goodGit.files.filter.?');
  assert.equal(provider.getSectionFilter('unstaged'), '?');
  assert.ok(
    (await provider.getSectionChildren('unstaged')).every((node) => node.kind === 'file' && node.file.status === '?'),
  );
  await vscode.commands.executeCommand('goodGit.files.filter.tracked');
  assert.equal(provider.getSectionFilter('unstaged'), 'tracked');
  assert.ok(
    (await provider.getSectionChildren('unstaged')).every((node) => node.kind === 'file' && node.file.status !== '?'),
  );
  await vscode.commands.executeCommand('goodGit.files.filter.all');
  await vscode.commands.executeCommand('goodGit.staged.filter.D');
  assert.deepEqual(await provider.getSectionChildren('staged'), []);
  assert.equal(provider.getSectionFilter('unstaged'), 'all');
  await vscode.commands.executeCommand('goodGit.staged.filter.all');
  await vscode.commands.executeCommand('goodGit.committed.filter.unpushed');
  assert.deepEqual(await provider.getSectionChildren('committed'), []);
  await vscode.commands.executeCommand('goodGit.committed.filter.unknown');
  const filteredCommits = await provider.getSectionChildren('committed');
  assert.equal(filteredCommits.length, 2);
  fileNamed(await provider.getSectionChildren('committed', filteredCommits[0]), 'renamed.txt');
  await vscode.commands.executeCommand('goodGit.committed.filter.all');
  const branchChanges = await provider.getSectionChildren('branch');
  assert.equal(branchChanges.length, 1);
  assert.ok(branchChanges.every((node) => node.kind === 'file'));
  assert.ok(registeredCommands.includes('goodGit.selectComparisonBase'));
  assert.equal(extension.packageJSON.contributes.configuration.properties['goodGit.baseBranch'].default, 'master');
  const branchRename = fileNamed(branchChanges, 'renamed.txt');
  assert.equal(branchRename.workingFile, undefined);
  assert.equal(branchRename.file.status, 'R');
  await vscode.window.showTextDocument(vscode.Uri.file(path.join(root, 'renamed.txt')));
  await vscode.commands.executeCommand('goodGit.openComparison');
  const branchComparison = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(branchComparison instanceof vscode.TabInputTextDiff);
  assert.equal(
    branchComparison.original.toString(),
    provider.snapshots.uri(root, branchRename.comparison.left).toString(),
  );
  assert.equal(
    branchComparison.modified.toString(),
    vscode.Uri.file(path.join(root, 'renamed.txt')).toString(),
  );
  console.log('PASS: argument-free Open Comparison compares the active file against the branch base');
  await vscode.window.showTextDocument(vscode.Uri.file(path.join(root, 'renamed.txt')));
  await vscode.commands.executeCommand('goodGit.compareWithBase');
  const baseComparison = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(baseComparison instanceof vscode.TabInputTextDiff);
  assert.equal(baseComparison.original.toString(), branchComparison.original.toString());
  assert.equal(baseComparison.modified.toString(), branchComparison.modified.toString());
  await vscode.commands.executeCommand('goodGit.openFile', branchRename);
  const revisionTab = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(revisionTab instanceof vscode.TabInputText);
  assert.equal(revisionTab.uri.toString(), provider.snapshots.uri(root, branchRename.comparison.right).toString());
  await vscode.commands.executeCommand('goodGit.compareWithBase');
  const snapshotComparison = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(snapshotComparison instanceof vscode.TabInputTextDiff);
  assert.equal(snapshotComparison.modified.toString(), branchComparison.modified.toString());
  const liveEditor = await vscode.window.showTextDocument(vscode.Uri.file(path.join(root, 'tracked.txt')));
  await liveEditor.edit((edit) => {
    edit.replace(new vscode.Range(0, 0, liveEditor.document.lineCount, 0), 'unsaved working edit\n');
  });
  assert.equal(liveEditor.document.isDirty, true);
  await vscode.commands.executeCommand('goodGit.compareWithBase');
  const unchangedComparison = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(unchangedComparison instanceof vscode.TabInputTextDiff);
  assert.equal((await vscode.workspace.openTextDocument(unchangedComparison.original)).getText(), 'committed\n');
  assert.equal(unchangedComparison.modified.toString(), liveEditor.document.uri.toString());
  assert.equal((await vscode.workspace.openTextDocument(unchangedComparison.modified)).getText(), 'unsaved working edit\n');
  assert.deepEqual(await provider.getSectionChildren('branch'), branchChanges);
  await provider.changeComparisonTarget('HEAD');
  const unsavedRetargeted = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(unsavedRetargeted instanceof vscode.TabInputTextDiff);
  assert.equal(unsavedRetargeted.modified.toString(), liveEditor.document.uri.toString());
  assert.equal((await vscode.workspace.openTextDocument(unsavedRetargeted.modified)).getText(), 'unsaved working edit\n');
  await vscode.commands.executeCommand('goodGit.compareWithBase');
  assert.ok(vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff);
  await vscode.window.showTextDocument(liveEditor.document);
  await vscode.commands.executeCommand('workbench.action.files.revert');
  assert.equal(liveEditor.document.isDirty, false);
  await provider.refresh();
  console.log('PASS: comparison shortcut includes unsaved edits without changing committed branch rows');
  await vscode.window.showTextDocument(vscode.Uri.file(path.join(root, 'renamed.txt')));
  await vscode.commands.executeCommand('goodGit.compareWithBase');
  assert.equal(provider.hasActiveBranchComparison(), true);
  await provider.changeComparisonTarget('HEAD');
  const retargeted = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(retargeted instanceof vscode.TabInputTextDiff);
  assert.equal((await vscode.workspace.openTextDocument(retargeted.original)).getText(), 'rename me\n');
  assert.equal(retargeted.modified.scheme, 'file');
  assert.equal(retargeted.modified.toString(), branchComparison.modified.toString());
  assert.equal(vscode.workspace.getConfiguration('goodGit', vscode.Uri.file(root)).get('baseBranch'), 'test-base');
  await assert.rejects(provider.changeComparisonTarget('missing-target'), /No base branch found/);
  await provider.changeComparisonTarget('test-base');
  const restoredTarget = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(restoredTarget instanceof vscode.TabInputTextDiff);
  assert.equal(restoredTarget.original.toString(), branchComparison.original.toString());
  assert.equal(restoredTarget.modified.toString(), branchComparison.modified.toString());
  await vscode.window.showTextDocument(vscode.Uri.file(path.join(root, 'renamed.txt')));
  assert.equal(provider.hasActiveBranchComparison(), false);
  console.log('PASS: diff target changes preserve the live file without altering the default base');
  await provider.openBranchFileComparison(root, 'untracked.txt');
  const untrackedComparison = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(untrackedComparison instanceof vscode.TabInputTextDiff);
  assert.equal((await vscode.workspace.openTextDocument(untrackedComparison.original)).getText(), '');
  assert.equal((await vscode.workspace.openTextDocument(untrackedComparison.modified)).getText(), 'new\n');
  assert.equal(untrackedComparison.modified.scheme, 'file');
  await provider.openBranchFileComparison(root, 'deleted.txt');
  const deletedComparison = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(deletedComparison instanceof vscode.TabInputTextDiff);
  assert.equal((await vscode.workspace.openTextDocument(deletedComparison.original)).getText(), 'delete me\n');
  assert.equal((await vscode.workspace.openTextDocument(deletedComparison.modified)).getText(), '');
  console.log('PASS: live base comparisons handle untracked and deleted working files');
  await vscode.commands.executeCommand('goodGit.openChange', branchRename);
  assert.equal(
    (await vscode.workspace.openTextDocument(provider.snapshots.uri(root, branchRename.comparison.right))).getText(),
    'rename me\n',
  );
  await vscode.commands.executeCommand('goodGit.branch.filter.M');
  assert.deepEqual(await provider.getSectionChildren('branch'), []);
  await vscode.commands.executeCommand('goodGit.branch.filter.all');
  await provider.setComparisonBase(root, 'HEAD');
  assert.equal(vscode.workspace.getConfiguration('goodGit', vscode.Uri.file(root)).get('baseBranch'), 'HEAD');
  assert.deepEqual(await provider.getSectionChildren('branch'), []);
  await assert.rejects(provider.setComparisonBase(root, 'missing-base'), /No base branch found/);
  assert.equal(vscode.workspace.getConfiguration('goodGit', vscode.Uri.file(root)).get('baseBranch'), 'HEAD');
  await provider.setComparisonBase(root, 'test-base');
  fileNamed(await provider.getSectionChildren('branch'), 'renamed.txt');
  console.log('PASS: comparison base selector persists, recomputes diffs, and rejects invalid refs');
  await vscode.commands.executeCommand('goodGit.pullRequest.filter.A');
  assert.equal(provider.getSectionFilter('pr'), 'A');
  await vscode.commands.executeCommand('goodGit.pullRequest.filter.all');
  assert.deepEqual(
    extension.packageJSON.contributes.views.goodGit.map((view: { name: string }) => view.name),
    ['Unstaged', 'Staged', 'Branch Changes', 'PR', 'Commits'],
  );
  console.log('PASS: panel dropdown commands, checked menu contributions, independent filters, and branch snapshots');

  const commits = await provider.getChildren(group('committed'));
  assert.equal(commits.length, 2);
  assert.ok(commits[0] && commits[1]);
  const renamed = fileNamed(await provider.getChildren(commits[0]), 'renamed.txt');
  assert.equal(renamed.comparison.left.path, 'old.txt');
  await vscode.commands.executeCommand('goodGit.openChange', renamed);
  const commitDiff = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(commitDiff instanceof vscode.TabInputTextDiff);
  assert.equal((await vscode.workspace.openTextDocument(commitDiff.original)).getText(), 'rename me\n');
  assert.equal((await vscode.workspace.openTextDocument(commitDiff.modified)).getText(), 'rename me\n');
  const initial = fileNamed(await provider.getChildren(commits[1]), 'tracked.txt');
  assert.equal(initial.comparison.left.revision, 'empty');
  console.log('PASS: committed rename and root-commit diffs');

  const updated = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      listener.dispose();
      reject(new Error('Index document did not refresh.'));
    }, 10_000);
    const listener = vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.uri.toString() === left.uri.toString() && event.document.getText() === 'restaged\n') {
        clearTimeout(timeout);
        listener.dispose();
        resolve();
      }
    });
  });
  await writeFile(path.join(root, 'tracked.txt'), 'restaged\n');
  await git(root, ['add', 'tracked.txt']);
  await provider.refresh();
  await updated;
  assert.equal(left.getText(), 'restaged\n');
  console.log('PASS: open index snapshots update after staging');

  const repositoryEvents = new vscode.EventEmitter<GitRepository>();
  const changeEvents = new vscode.EventEmitter<void>();
  let lookupResult: () => Promise<import('../../github').PullRequest | undefined> = async () => undefined;
  const viewedOnGitHub = new Set(['src/pending.txt']);
  let rejectReviewUpdate = false;
  let rejectReviewLookup = false;
  const reviewMutations: { path: string; viewed: boolean }[] = [];
  const prProvider = new ChangesProvider(
    {
      repositories: [
        {
          rootUri: vscode.Uri.file(root),
          state: { onDidChange: changeEvents.event },
        },
      ],
      onDidOpenRepository: repositoryEvents.event,
      onDidCloseRepository: repositoryEvents.event,
    },
    async () => lookupResult(),
    async () => ({
      base: 'a'.repeat(40),
      files: [
        { path: 'src/reviewed.txt', status: 'M' },
        { path: 'src/pending.txt', status: 'M' },
        { path: 'new.txt', status: 'A' },
      ],
    }),
    async () => {
      if (rejectReviewLookup) throw new Error('GitHub review state unavailable');
      return { id: 'PR_42', viewed: new Set(viewedOnGitHub) };
    },
    async (_root, _pr, id, filePath, viewed) => {
      assert.equal(id, 'PR_42');
      if (rejectReviewUpdate) throw new Error('GitHub update denied');
      reviewMutations.push({ path: filePath, viewed });
      if (viewed) viewedOnGitHub.add(filePath);
      else viewedOnGitHub.delete(filePath);
    },
  );
  try {
    await vscode.workspace
      .getConfiguration('goodGit')
      .update('github.enabled', true, vscode.ConfigurationTarget.Workspace);
    await prProvider.refresh(true);
    const empty = await prProvider.getSectionChildren('pr');
    assert.equal(empty.length, 1);
    assert.ok(empty[0]?.kind === 'message' && empty[0].label.startsWith('No open PR for '));
    lookupResult = async () => {
      throw new Error('gh authentication required');
    };
    await prProvider.refresh(true);
    const unavailable = await prProvider.getSectionChildren('pr');
    assert.ok(unavailable[0]?.kind === 'message' && unavailable[0].detail?.includes('gh authentication required'));
    let finishLookup!: (pr: import('../../github').PullRequest) => void;
    let lookupStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    const pending = new Promise<import('../../github').PullRequest>((resolve) => {
      finishLookup = resolve;
    });
    lookupResult = () => {
      lookupStarted();
      return pending;
    };
    const refreshing = prProvider.refresh(true);
    await started;
    prProvider.setSectionFilter('pr', 'M');
    const loading = await prProvider.getSectionChildren('pr');
    assert.ok(loading[0]?.kind === 'message' && loading[0].label === 'Checking for an open PR...');
    finishLookup({
      number: 42,
      title: 'Test PR',
      url: 'https://github.example.com/team/repo/pull/42',
      state: 'OPEN',
      base: 'a'.repeat(40),
      head: 'b'.repeat(40),
      remote: { host: 'github.example.com', name: 'team/repo' },
    });
    await refreshing;
    const found = await prProvider.getSectionChildren('pr');
    assert.ok(found[0]?.kind === 'pr' && found[0].pr.number === 42);
    console.log('PASS: PR section shows loading, no-match, errors, and successful lookup under file filters');
    const prNode = found[0];
    const prFiles = await prProvider.getSectionChildren('pr', prNode);
    assert.equal(prFiles.length, 2);
    const reviewed = fileNamed(prFiles, 'src/reviewed.txt');
    const checkboxState = (provider: ChangesProvider, node: ChangeNode) => {
      const checkbox = provider.getTreeItem(node, 'pr').checkboxState;
      assert.ok(checkbox && typeof checkbox === 'object');
      return checkbox.state;
    };
    assert.equal(checkboxState(prProvider, reviewed), vscode.TreeItemCheckboxState.Unchecked);
    assert.equal(
      checkboxState(prProvider, fileNamed(prFiles, 'src/pending.txt')),
      vscode.TreeItemCheckboxState.Checked,
    );
    assert.equal(provider.getTreeItem(tracked).checkboxState, undefined);
    await prProvider.setViewed([[reviewed, vscode.TreeItemCheckboxState.Checked]]);
    assert.ok(viewedOnGitHub.has(reviewed.file.path));
    assert.deepEqual(reviewMutations[0], { path: reviewed.file.path, viewed: true });
    assert.equal(checkboxState(prProvider, reviewed), vscode.TreeItemCheckboxState.Checked);
    lookupResult = async () => prNode.pr;
    viewedOnGitHub.delete('src/pending.txt');
    await prProvider.refresh(true);
    const refreshed = fileNamed(await prProvider.getSectionChildren('pr', prNode), 'src/reviewed.txt');
    assert.equal(checkboxState(prProvider, refreshed), vscode.TreeItemCheckboxState.Checked);
    assert.equal(
      checkboxState(prProvider, fileNamed(await prProvider.getSectionChildren('pr', prNode), 'src/pending.txt')),
      vscode.TreeItemCheckboxState.Unchecked,
    );
    rejectReviewUpdate = true;
    await assert.rejects(
      prProvider.setViewed([[reviewed, vscode.TreeItemCheckboxState.Unchecked]]),
      /GitHub update denied/,
    );
    assert.equal(checkboxState(prProvider, refreshed), vscode.TreeItemCheckboxState.Checked);
    rejectReviewUpdate = false;
    prProvider.setHideViewed(true);
    assert.deepEqual(
      (await prProvider.getSectionChildren('pr', prNode)).map((node) => node.kind === 'file' && node.file.path),
      ['src/pending.txt'],
    );
    prProvider.setSectionLayout('pr', 'tree');
    const folders = await prProvider.getSectionChildren('pr', prNode);
    assert.equal(folders.length, 1);
    assert.ok(folders[0]?.kind === 'folder');
    assert.equal((await prProvider.getSectionChildren('pr', folders[0])).length, 1);
    await prProvider.setViewed([[reviewed, vscode.TreeItemCheckboxState.Unchecked]]);
    assert.ok(!viewedOnGitHub.has(reviewed.file.path));
    assert.equal((await prProvider.getSectionChildren('pr', folders[0])).length, 1);
    const unhidden = await prProvider.getSectionChildren('pr', prNode);
    assert.equal((await prProvider.getSectionChildren('pr', unhidden[0])).length, 2);
    await prProvider.setViewed([[reviewed, vscode.TreeItemCheckboxState.Checked]]);
    prProvider.setHideViewed(false);
    prProvider.setSectionLayout('pr', 'list');
    const updatedPr = { ...prNode, pr: { ...prNode.pr, head: 'c'.repeat(40) } };
    const newRevision = fileNamed(await prProvider.getSectionChildren('pr', updatedPr), 'src/reviewed.txt');
    assert.equal(checkboxState(prProvider, newRevision), vscode.TreeItemCheckboxState.Checked);
    viewedOnGitHub.delete(reviewed.file.path);
    await prProvider.refresh(true);
    await prProvider.getSectionChildren('pr', updatedPr);
    assert.equal(checkboxState(prProvider, newRevision), vscode.TreeItemCheckboxState.Unchecked);
    const otherPr = { ...reviewed, pullRequest: { ...prNode.pr, url: 'https://github.example.com/team/repo/pull/43' } };
    assert.equal(checkboxState(prProvider, otherPr), vscode.TreeItemCheckboxState.Unchecked);
    assert.equal((await prProvider.getSectionChildren('pr', prNode)).length, 2);
    prProvider.setSectionFilter('pr', 'all');
    assert.equal((await prProvider.getSectionChildren('pr', prNode)).length, 3);
    await Promise.all([
      prProvider.setViewed([[reviewed, vscode.TreeItemCheckboxState.Checked]]),
      prProvider.setViewed([[reviewed, vscode.TreeItemCheckboxState.Unchecked]]),
    ]);
    assert.equal(viewedOnGitHub.has(reviewed.file.path), false);
    assert.equal(checkboxState(prProvider, reviewed), vscode.TreeItemCheckboxState.Unchecked);
    rejectReviewLookup = true;
    await prProvider.refresh(true);
    const reviewError = await prProvider.getSectionChildren('pr', prNode);
    assert.ok(reviewError[0]?.kind === 'message' && reviewError[0].detail?.includes('GitHub review state unavailable'));
    rejectReviewLookup = false;
    assert.equal((await prProvider.getSectionChildren('pr', prNode)).length, 3);
    console.log(
      'PASS: PR Viewed state syncs both ways with GitHub, preserves state on failure, and filters in list/tree layouts',
    );
  } finally {
    prProvider.dispose();
    repositoryEvents.dispose();
    changeEvents.dispose();
    await vscode.workspace
      .getConfiguration('goodGit')
      .update('github.enabled', false, vscode.ConfigurationTarget.Workspace);
  }
}
