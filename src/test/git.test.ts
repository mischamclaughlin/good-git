import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  branchFiles,
  commitFiles,
  git,
  parseDiff,
  parseStatus,
  recentCommits,
  safeFilePath,
  workingChanges,
} from '../git';

test('status separates staging, untracked paths, renames, and conflicts', () => {
  const changes = parseStatus('MM file.txt\0?? new file.txt\0RM renamed.txt\0old.txt\0 D gone.txt\0UU conflict.txt\0');
  assert.deepEqual(changes.untracked, [{ path: 'new file.txt', status: '?' }]);
  assert.equal(changes.staged.length, 2);
  assert.equal(changes.staged[1]!.originalPath, 'old.txt');
  assert.equal(changes.unstaged.length, 4);
  assert.equal(changes.unstaged[1]!.originalPath, undefined);
  assert.equal(changes.unstaged[3]!.conflict, true);
});

test('diff parsing preserves unusual paths and rename destinations', () => {
  assert.deepEqual(parseDiff('R100\0old\nname.txt\0new name.txt\0D\0gone.txt\0'), [
    { status: 'R', originalPath: 'old\nname.txt', path: 'new name.txt' },
    { status: 'D', path: 'gone.txt' },
  ]);
});

test('repository paths cannot escape their root', () => {
  assert.throws(() => safeFilePath('/repo', '../secrets'));
  assert.throws(() => safeFilePath('/repo', '/elsewhere/file'));
  assert.equal(safeFilePath('/repo', 'nested/file'), '/repo/nested/file');
});

test('real Git repository: first commit, rename, staged and working snapshots', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'git-panel-'));
  try {
    await git(root, ['init']);
    await git(root, ['config', 'user.name', 'Test User']);
    await git(root, ['config', 'user.email', 'test@example.invalid']);
    await writeFile(path.join(root, 'original.txt'), 'first\n');
    await git(root, ['add', '.']);
    await git(root, ['commit', '-m', 'Initial commit']);
    const initial = (await recentCommits(root, 10))[0]!;
    assert.equal(initial.subject, 'Initial commit');
    assert.deepEqual(await commitFiles(root, initial.hash), {
      parent: undefined,
      files: [{ path: 'original.txt', status: 'A' }],
    });
    await rename(path.join(root, 'original.txt'), path.join(root, 'renamed.txt'));
    await git(root, ['add', '-A']);
    await git(root, ['commit', '-m', 'Rename file']);
    const history = await recentCommits(root, 10);
    assert.equal(history.length, 2);
    assert.equal(history[1]!.hash, initial.hash);
    const renamed = await commitFiles(root, history[0]!.hash);
    assert.equal(renamed.parent, initial.hash);
    assert.deepEqual(renamed.files, [{ path: 'renamed.txt', originalPath: 'original.txt', status: 'R' }]);
    await writeFile(path.join(root, 'renamed.txt'), 'staged\n');
    await git(root, ['add', '.']);
    await writeFile(path.join(root, 'renamed.txt'), 'working\n');
    await writeFile(path.join(root, 'new\nfile.txt'), 'untracked\n');
    const changes = await workingChanges(root);
    assert.equal(changes.staged[0]!.status, 'M');
    assert.equal(changes.unstaged[0]!.status, 'M');
    assert.equal(changes.untracked[0]!.path, 'new\nfile.txt');
    assert.equal(await git(root, ['show', ':renamed.txt']), 'staged\n');
    assert.equal(await git(root, ['show', 'HEAD:renamed.txt']), 'first\n');
    await git(root, ['branch', 'test-base', initial.hash]);
    const branch = await branchFiles(root, history[0]!.hash, 'test-base');
    assert.equal(branch.base, initial.hash);
    assert.deepEqual(branch.files, renamed.files);
    await assert.rejects(branchFiles(root, history[0]!.hash, 'missing-base'), /No base branch found/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
