import * as vscode from 'vscode';
import { git, safeFilePath } from './git';
import { remoteContent } from './github';
import type { Snapshot } from './comparisons';

export const SNAPSHOT_SCHEME = 'good-git-snapshot';

export class SnapshotProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;

  constructor(private readonly knownRoot: (root: string) => boolean) {}

  uri(root: string, snapshot: Snapshot): vscode.Uri {
    if (snapshot.revision === 'working') return vscode.Uri.file(safeFilePath(root, snapshot.path));
    return vscode.Uri.from({
      scheme: SNAPSHOT_SCHEME,
      path: `/${snapshot.path}`,
      query: JSON.stringify({ root, ...snapshot }),
    });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const data: unknown = JSON.parse(uri.query);
    if (!data || typeof data !== 'object') throw new Error('Invalid revision document.');
    const snapshot = data as Snapshot & { root: string };
    if (
      !vscode.workspace.isTrusted ||
      !this.knownRoot(snapshot.root) ||
      typeof snapshot.path !== 'string' ||
      typeof snapshot.revision !== 'string'
    )
      throw new Error('Revision is not in a trusted open repository.');
    safeFilePath(snapshot.root, snapshot.path);
    if (snapshot.revision === 'empty') return '';
    if (snapshot.revision !== 'index' && !/^[a-f0-9]{40,64}$/.test(snapshot.revision))
      throw new Error('Invalid Git revision.');
    let content: string;
    try {
      const spec = snapshot.revision === 'index' ? `:${snapshot.path}` : `${snapshot.revision}:${snapshot.path}`;
      content = await git(snapshot.root, ['show', '--no-ext-diff', '--no-textconv', spec]);
    } catch (error) {
      if (!snapshot.remote || snapshot.revision === 'index') throw error;
      const remote = snapshot.remote;
      if (!/^[a-zA-Z0-9.-]+$/.test(remote.host) || !/^[\w.-]+\/[\w.-]+$/.test(remote.name)) {
        throw new Error('Invalid GitHub repository.', { cause: error });
      }
      content = await remoteContent(snapshot.root, remote, snapshot.revision, snapshot.path);
    }
    return content.includes('\0') ? 'Binary file: text diff is unavailable.\n' : content;
  }

  refreshIndex(): void {
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme !== SNAPSHOT_SCHEME) continue;
      const snapshot = JSON.parse(document.uri.query) as Snapshot;
      if (snapshot.revision === 'index') this.changed.fire(document.uri);
    }
  }

  dispose(): void {
    this.changed.dispose();
  }
}
