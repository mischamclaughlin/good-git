import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { workingComparison, revisionComparison } from '../comparisons';

test('untracked and staged-added files compare against empty content', () => {
  assert.equal(workingComparison({ path: 'new', status: '?' }, 'untracked').left.revision, 'empty');
  const added = workingComparison({ path: 'new', status: 'A' }, 'staged', 'abc');
  assert.equal(added.left.revision, 'empty');
  assert.equal(added.right.revision, 'index');
});

test('tracked and staged changes use distinct snapshots', () => {
  const file = { path: 'file', status: 'M' };
  assert.equal(workingComparison(file, 'unstaged', 'abc').left.revision, 'index');
  assert.equal(workingComparison(file, 'unstaged', 'abc').right.revision, 'working');
  assert.equal(workingComparison(file, 'staged', 'abc').left.revision, 'abc');
  assert.equal(workingComparison(file, 'staged', 'abc').right.revision, 'index');
});

test('deleted files, root commits, renames, and conflicts use correct snapshots', () => {
  assert.equal(workingComparison({ path: 'gone', status: 'D' }, 'unstaged').right.revision, 'empty');
  assert.equal(revisionComparison({ path: 'new', status: 'A' }, undefined, 'abc', 'initial').left.revision, 'empty');
  const renamed = revisionComparison({ path: 'new', originalPath: 'old', status: 'R' }, 'base', 'head', 'commit');
  assert.equal(renamed.left.path, 'old');
  assert.equal(renamed.right.path, 'new');
  assert.equal(
    workingComparison({ path: 'conflict', status: 'U', conflict: true }, 'unstaged', 'abc').left.revision,
    'abc',
  );
});
