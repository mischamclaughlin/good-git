import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { currentPullRequest, parsePullRequest, parsePullRequestFiles } from '../github';

test('GitHub PR metadata supports GitHub Enterprise URLs', () => {
  const pr = parsePullRequest({
    number: 42,
    title: 'Change',
    url: 'https://github.example.com/team/repo/pull/42',
    state: 'OPEN',
    baseRefOid: 'a'.repeat(40),
    headRefOid: 'b'.repeat(40),
  });
  assert.deepEqual(pr.remote, { host: 'github.example.com', name: 'team/repo' });
  assert.throws(() => parsePullRequest({ url: 'http://example.com' }));
});

test('GitHub file statuses preserve rename paths', () => {
  assert.deepEqual(
    parsePullRequestFiles([
      { filename: 'new', previous_filename: 'old', status: 'renamed' },
      { filename: 'gone', status: 'removed' },
    ]),
    [
      { path: 'new', originalPath: 'old', status: 'R' },
      { path: 'gone', originalPath: undefined, status: 'D' },
    ],
  );
});

test('PR lookup explicitly requests an open PR for the current branch', async () => {
  const pr = await currentPullRequest('/repo', 'feature/example', async (root, executable, args) => {
    assert.equal(root, '/repo');
    assert.equal(executable, 'gh');
    assert.deepEqual(args, [
      'pr',
      'list',
      '--head',
      'feature/example',
      '--state',
      'open',
      '--limit',
      '1',
      '--json',
      'number,title,url,state,baseRefOid,headRefOid',
    ]);
    return JSON.stringify([
      {
        number: 42,
        title: 'Change',
        url: 'https://github.example.com/team/repo/pull/42',
        state: 'OPEN',
        baseRefOid: 'a'.repeat(40),
        headRefOid: 'b'.repeat(40),
      },
    ]);
  });
  assert.equal(pr?.number, 42);
  assert.equal(pr?.remote.host, 'github.example.com');
});

test('PR lookup distinguishes no match from authentication and response errors', async () => {
  assert.equal(await currentPullRequest('/repo', 'feature', async () => '[]'), undefined);
  await assert.rejects(
    currentPullRequest('/repo', 'feature', async () => {
      throw new Error('Run gh auth login');
    }),
    /gh auth login/,
  );
  await assert.rejects(
    currentPullRequest('/repo', 'feature', async () => '{}'),
    /Invalid GitHub PR list/,
  );
});
