import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { parsePullRequest, parsePullRequestFiles } from '../github';

test('GitHub PR metadata supports GitHub Enterprise URLs', () => {
  const pr = parsePullRequest({
    number: 42, title: 'Change', url: 'https://github.example.com/team/repo/pull/42', state: 'OPEN',
    baseRefOid: 'a'.repeat(40), headRefOid: 'b'.repeat(40),
  });
  assert.deepEqual(pr.remote, { host: 'github.example.com', name: 'team/repo' });
  assert.throws(() => parsePullRequest({ url: 'http://example.com' }));
});

test('GitHub file statuses preserve rename paths', () => {
  assert.deepEqual(parsePullRequestFiles([
    { filename: 'new', previous_filename: 'old', status: 'renamed' },
    { filename: 'gone', status: 'removed' },
  ]), [
    { path: 'new', originalPath: 'old', status: 'R' },
    { path: 'gone', originalPath: undefined, status: 'D' },
  ]);
});