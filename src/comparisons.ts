import type { ChangedFile } from './git';
import type { RemoteRepository } from './github';

export interface Snapshot {
  revision: string;
  path: string;
  remote?: RemoteRepository;
}
export interface Comparison {
  left: Snapshot;
  right: Snapshot;
  title: string;
}

export function workingComparison(
  file: ChangedFile,
  group: 'untracked' | 'unstaged' | 'staged',
  head?: string,
): Comparison {
  const leftRevision =
    group === 'untracked' || file.status === 'A' || (group === 'staged' && !head)
      ? 'empty'
      : group === 'staged' || file.conflict
        ? (head ?? 'empty')
        : 'index';
  return {
    left: { revision: leftRevision, path: file.originalPath ?? file.path },
    right: {
      revision: file.status === 'D' ? 'empty' : group === 'staged' ? 'index' : 'working',
      path: file.path,
    },
    title: `${file.path} (${file.conflict ? 'conflict vs HEAD' : group})`,
  };
}

export function revisionComparison(
  file: ChangedFile,
  base: string | undefined,
  head: string,
  label: string,
  remote?: RemoteRepository,
): Comparison {
  return {
    left: {
      revision: !base || file.status === 'A' ? 'empty' : base,
      path: file.originalPath ?? file.path,
      remote,
    },
    right: {
      revision: file.status === 'D' ? 'empty' : head,
      path: file.path,
      remote,
    },
    title: `${file.path} (${label})`,
  };
}
