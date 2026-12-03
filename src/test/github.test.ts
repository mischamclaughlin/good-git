import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  currentPullRequest,
  parsePullRequest,
  parsePullRequestFiles,
  pullRequestReviewState,
  setPullRequestFileViewed,
  type PullRequest,
} from '../github';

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

const reviewPr: PullRequest = {
  number: 42,
  title: 'Review',
  url: 'https://github.example.com/team/repo/pull/42',
  state: 'OPEN',
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  remote: { host: 'github.example.com', name: 'team/repo' },
};

test('PR review state reads paginated GitHub viewer state including dismissed files', async () => {
  const state = await pullRequestReviewState('/repo', reviewPr, async (root, executable, args) => {
    assert.equal(root, '/repo');
    assert.equal(executable, 'gh');
    assert.ok(args.includes('--paginate') && args.includes('--slurp'));
    assert.equal(args[args.indexOf('--hostname') + 1], 'github.example.com');
    assert.ok(args.includes('owner=team') && args.includes('name=repo') && args.includes('number=42'));
    return JSON.stringify([
      {
        data: {
          repository: {
            pullRequest: {
              id: 'PR_42',
              files: {
                nodes: [
                  { path: 'seen.txt', viewerViewedState: 'VIEWED' },
                  { path: 'pending.txt', viewerViewedState: 'UNVIEWED' },
                ],
              },
            },
          },
        },
      },
      {
        data: {
          repository: {
            pullRequest: {
              id: 'PR_42',
              files: {
                nodes: [
                  { path: 'changed.txt', viewerViewedState: 'DISMISSED' },
                  { path: 'nested/seen.txt', viewerViewedState: 'VIEWED' },
                ],
              },
            },
          },
        },
      },
    ]);
  });
  assert.equal(state.id, 'PR_42');
  assert.deepEqual([...state.viewed], ['seen.txt', 'nested/seen.txt']);
  await assert.rejects(
    pullRequestReviewState('/repo', reviewPr, async () => '[{"errors":[{"message":"Denied"}]}]'),
    /could not load/,
  );
});

test('PR Viewed mutations mark and unmark exact paths and surface GitHub errors', async () => {
  for (const viewed of [true, false]) {
    const mutation = viewed ? 'markFileAsViewed' : 'unmarkFileAsViewed';
    await setPullRequestFileViewed(
      '/repo',
      reviewPr,
      'PR_42',
      'a file\nname.txt',
      viewed,
      async (root, executable, args) => {
        assert.equal(root, '/repo');
        assert.equal(executable, 'gh');
        assert.equal(args[args.indexOf('--hostname') + 1], 'github.example.com');
        assert.ok(args.some((arg) => arg.includes(`${mutation}(input:`)));
        assert.ok(args.includes('id=PR_42') && args.includes('path=a file\nname.txt'));
        return JSON.stringify({ data: { [mutation]: { clientMutationId: null } } });
      },
    );
  }
  await assert.rejects(
    setPullRequestFileViewed('/repo', reviewPr, 'PR_42', 'file', true, async () => '{"errors":[{"message":"Denied"}]}'),
    /could not update/,
  );
});
