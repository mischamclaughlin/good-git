import { runTests } from '@vscode/test-electron';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { git } from '../git';

async function main(): Promise<void> {
  const temp = await mkdtemp(path.join(tmpdir(), 'good-git-host-'));
  const root = path.join(temp, 'repository');
  try {
    await mkdir(path.join(root, '.vscode'), { recursive: true });
    await writeFile(
      path.join(root, '.vscode', 'settings.json'),
      JSON.stringify({ 'goodGit.github.enabled': false, 'goodGit.baseBranch': 'test-base' }),
    );
    await git(root, ['init']);
    await git(root, ['config', 'user.name', 'Test User']);
    await git(root, ['config', 'user.email', 'test@example.invalid']);
    await git(root, ['config', 'commit.gpgsign', 'false']);
    await git(root, ['config', 'core.hooksPath', '/dev/null']);
    await writeFile(path.join(root, 'tracked.txt'), 'committed\n');
    await writeFile(path.join(root, 'deleted.txt'), 'delete me\n');
    await writeFile(path.join(root, 'old.txt'), 'rename me\n');
    await git(root, ['add', '.']);
    await git(root, ['commit', '-m', 'Initial commit']);
    await git(root, ['branch', 'test-base']);
    await rename(path.join(root, 'old.txt'), path.join(root, 'renamed.txt'));
    await git(root, ['add', '-A']);
    await git(root, ['commit', '-m', 'Rename file']);
    await writeFile(path.join(root, 'tracked.txt'), 'staged\n');
    await git(root, ['add', 'tracked.txt']);
    await writeFile(path.join(root, 'tracked.txt'), 'working\n');
    await writeFile(path.join(root, 'untracked.txt'), 'new\n');
    await mkdir(path.join(root, 'src', 'nested'), { recursive: true });
    await writeFile(path.join(root, 'src', 'nested', 'example.txt'), 'nested\n');
    await writeFile(path.join(root, 'src', 'sibling.txt'), 'sibling\n');
    await rm(path.join(root, 'deleted.txt'));
    const executable =
      process.env.VSCODE_EXECUTABLE_PATH ??
      (process.platform === 'darwin'
        ? ['Code', 'Electron']
            .map((name) => `/Applications/Visual Studio Code.app/Contents/MacOS/${name}`)
            .find(existsSync)
        : undefined);
    await runTests({
      extensionDevelopmentPath: path.resolve(__dirname, '../..'),
      extensionTestsPath: path.resolve(__dirname, 'host/index.js'),
      ...(executable ? { vscodeExecutablePath: executable } : {}),
      extensionTestsEnv: { GOOD_GIT_TEST_ROOT: root },
      launchArgs: [
        root,
        '--disable-workspace-trust',
        '--skip-welcome',
        '--skip-release-notes',
        '--disable-extensions',
        '--user-data-dir',
        path.join(temp, 'user-data'),
        '--extensions-dir',
        path.join(temp, 'extensions'),
      ],
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
