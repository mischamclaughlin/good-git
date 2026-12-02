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
