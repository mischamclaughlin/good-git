import { run, type ChangedFile } from './git';

export interface RemoteRepository {
  host: string;
  name: string;
}

export interface PullRequest {
  number: number;
  title: string;
  url: string;
  state: string;
  base: string;
  head: string;
  remote: RemoteRepository;
}

export interface PullRequestReviewState {
  id: string;
  viewed: Set<string>;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') throw new Error('Invalid GitHub response.');
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Missing field in GitHub response.');
  return value;
}

export function parsePullRequest(value: unknown): PullRequest {
  const data = object(value);
  const url = new URL(text(data.url));
  const segments = url.pathname.split('/').filter(Boolean);
  if (
    url.protocol !== 'https:' ||
    segments.length !== 4 ||
    segments[2] !== 'pull' ||
    !Number.isInteger(data.number) ||
    !/^[a-f0-9]{40,64}$/.test(text(data.baseRefOid)) ||
    !/^[a-f0-9]{40,64}$/.test(text(data.headRefOid))
  ) {
    throw new Error('Invalid pull request metadata.');
  }
  return {
    number: data.number as number,
    title: text(data.title),
    url: url.toString(),
    state: text(data.state),
    base: text(data.baseRefOid),
    head: text(data.headRefOid),
    remote: { host: url.hostname, name: `${segments[0]}/${segments[1]}` },
  };
}

export function parsePullRequestFiles(value: unknown): ChangedFile[] {
  if (!Array.isArray(value)) throw new Error('Invalid GitHub file list.');
  const statuses: Record<string, string> = {
    added: 'A',
    removed: 'D',
    modified: 'M',
    renamed: 'R',
    copied: 'C',
    changed: 'M',
    unchanged: 'M',
  };
  return value.map((value) => {
    const data = object(value);
    const status = statuses[text(data.status)];
    if (!status) throw new Error('Unknown GitHub file status.');
    return {
      path: text(data.filename),
      status,
      originalPath: typeof data.previous_filename === 'string' ? data.previous_filename : undefined,
    };
  });
}

export async function currentPullRequest(
  root: string,
  branch: string,
  execute: typeof run = run,
): Promise<PullRequest | undefined> {
  const output = await execute(root, 'gh', [
    'pr',
    'list',
    '--head',
    branch,
    '--state',
    'open',
    '--limit',
    '1',
    '--json',
    'number,title,url,state,baseRefOid,headRefOid',
  ]);
  const results: unknown = JSON.parse(output);
  if (!Array.isArray(results)) throw new Error('Invalid GitHub PR list.');
  if (results.length === 0) return undefined;
  const pr = parsePullRequest(results[0]);
  return pr.state === 'OPEN' ? pr : undefined;
}

function api(root: string, remote: RemoteRepository, endpoint: string, extra: string[] = []): Promise<string> {
  return run(root, 'gh', ['api', '--hostname', remote.host, endpoint, ...extra]);
}

export async function pullRequestFiles(root: string, pr: PullRequest): Promise<{ base: string; files: ChangedFile[] }> {
  const [comparison, pages] = await Promise.all([
    api(root, pr.remote, `repos/${pr.remote.name}/compare/${pr.base}...${pr.head}`),
    api(root, pr.remote, `repos/${pr.remote.name}/pulls/${pr.number}/files?per_page=100`, ['--paginate', '--slurp']),
  ]);
  const mergeBase = text(object(object(JSON.parse(comparison)).merge_base_commit).sha);
  if (!/^[a-f0-9]{40,64}$/.test(mergeBase)) throw new Error('Invalid PR merge base.');
  const filePages: unknown = JSON.parse(pages);
  if (!Array.isArray(filePages) || !filePages.every(Array.isArray))
    throw new Error('Invalid paginated GitHub response.');
  return { base: mergeBase, files: parsePullRequestFiles(filePages.flat()) };
}

export async function remoteContent(
  root: string,
  remote: RemoteRepository,
  revision: string,
  filePath: string,
): Promise<string> {
  const encoded = filePath.split('/').map(encodeURIComponent).join('/');
  return api(root, remote, `repos/${remote.name}/contents/${encoded}`, [
    '--method',
    'GET',
    '--header',
    'Accept: application/vnd.github.raw+json',
    '-f',
    `ref=${revision}`,
  ]);
}

export async function pullRequestReviewState(
  root: string,
  pr: PullRequest,
  execute: typeof run = run,
): Promise<PullRequestReviewState> {
  const [owner, name] = pr.remote.name.split('/');
  const output = await execute(root, 'gh', [
    'api',
    'graphql',
    '--hostname',
    pr.remote.host,
    '--paginate',
    '--slurp',
    '-f',
    'query=query($owner: String!, $name: String!, $number: Int!, $endCursor: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { id files(first: 100, after: $endCursor) { nodes { path viewerViewedState } pageInfo { hasNextPage endCursor } } } } }',
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
    '-F',
    `number=${pr.number}`,
  ]);
  const pages: unknown = JSON.parse(output);
  if (!Array.isArray(pages) || !pages.length) throw new Error('Invalid GitHub review state.');
  const viewed = new Set<string>();
  let id = '';
  for (const page of pages) {
    const response = object(page);
    if (response.errors) throw new Error('GitHub could not load PR viewed state.');
    const pullRequest = object(object(object(response.data).repository).pullRequest);
    const pageId = text(pullRequest.id);
    if (id && id !== pageId) throw new Error('Inconsistent GitHub PR review state.');
    id = pageId;
    const nodes: unknown = object(pullRequest.files).nodes;
    if (!Array.isArray(nodes)) throw new Error('Invalid GitHub reviewed file list.');
    for (const node of nodes) {
      const file = object(node);
      const filePath = text(file.path);
      if (!['VIEWED', 'UNVIEWED', 'DISMISSED'].includes(text(file.viewerViewedState)))
        throw new Error('Invalid GitHub file viewed state.');
      if (file.viewerViewedState === 'VIEWED') viewed.add(filePath);
    }
  }
  return { id, viewed };
}

export async function setPullRequestFileViewed(
  root: string,
  pr: PullRequest,
  id: string,
  filePath: string,
  viewed: boolean,
  execute: typeof run = run,
): Promise<void> {
  const mutation = viewed ? 'markFileAsViewed' : 'unmarkFileAsViewed';
  const response = object(
    JSON.parse(
      await execute(root, 'gh', [
        'api',
        'graphql',
        '--hostname',
        pr.remote.host,
        '-f',
        `query=mutation($id: ID!, $path: String!) { ${mutation}(input: {pullRequestId: $id, path: $path}) { clientMutationId } }`,
        '-f',
        `id=${id}`,
        '-f',
        `path=${filePath}`,
      ]),
    ),
  );
  if (response.errors || !object(response.data)[mutation]) throw new Error('GitHub could not update PR viewed state.');
}
