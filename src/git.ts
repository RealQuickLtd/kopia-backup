import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function git(cwd: string, args: string[], maxBuffer = 256 * 1024 * 1024): Promise<string> {
  const { stdout } = await exec('git', ['-c', 'safe.directory=*', '-c', 'core.quotepath=off', ...args], {
    cwd,
    maxBuffer,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
  });
  return stdout;
}

async function tryGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await git(cwd, args)).trim();
  } catch {
    return null;
  }
}

export interface GitInfo {
  root: string;
  hash: string; // "" for a repo without commits
  branch: string;
  remote: string | null; // credentials stripped
  dirty: number; // tracked files changed (staged or not) but not committed
  untracked: number; // new files git doesn't track yet (still backed up unless ignored)
  unpushed: number | null; // null = no upstream
  lastCommitAt: string | null;
  lastCommitSubject: string | null;
}

/** Returns the repo's top-level directory if `folder` is inside a git work tree. */
export async function gitRoot(folder: string): Promise<string | null> {
  return tryGit(folder, ['rev-parse', '--show-toplevel']);
}

export function stripCredentials(url: string): string {
  return url.replace(/^(\w+:\/\/)[^@/]+@/, '$1');
}

export async function gitInfo(folder: string, root: string): Promise<GitInfo> {
  const [hash, branch, remote, status, unpushed, last] = await Promise.all([
    tryGit(folder, ['rev-parse', 'HEAD']),
    tryGit(folder, ['rev-parse', '--abbrev-ref', 'HEAD']),
    tryGit(folder, ['remote', 'get-url', 'origin']),
    tryGit(folder, ['status', '--porcelain=v1', '-z']),
    tryGit(folder, ['rev-list', '--count', '@{upstream}..HEAD']),
    tryGit(folder, ['log', '-1', '--format=%cI%x00%s']),
  ]);
  const [lastAt, lastSubject] = last ? last.split('\0') : [];
  return {
    root,
    hash: hash && /^[0-9a-f]{40,64}$/.test(hash) ? hash : '',
    branch: branch ?? '',
    remote: remote ? stripCredentials(remote) : null,
    ...countStatus(status ?? ''),
    unpushed: unpushed !== null && /^\d+$/.test(unpushed) ? Number(unpushed) : null,
    lastCommitAt: lastAt || null,
    lastCommitSubject: lastSubject || null,
  };
}

/**
 * Uses plumbing `diff-index` on purpose: porcelain `git diff` refreshes and rewrites .git/index
 * when file ctimes changed (which hard-linking into the stage does), even with GIT_OPTIONAL_LOCKS=0.
 * The backup must never modify the repository it is backing up.
 */
/** Parses `git status --porcelain=v1 -z`. Renames/copies carry an extra path entry that isn't a change of its own. */
function countStatus(out: string): { dirty: number; untracked: number } {
  const parts = out.split('\0').filter(Boolean);
  let dirty = 0;
  let untracked = 0;
  for (let i = 0; i < parts.length; i++) {
    const xy = parts[i]!.slice(0, 2);
    if (xy === '??') untracked++;
    else if (xy !== '!!') dirty++;
    if (xy[0] === 'R' || xy[0] === 'C') i++;
  }
  return { dirty, untracked };
}

export async function uncommittedPatch(folder: string): Promise<string | null> {
  try {
    const out = await git(folder, ['diff-index', '-p', '--binary', 'HEAD'], 100 * 1024 * 1024);
    return out.length ? out : null;
  } catch {
    return null;
  }
}

/** Tracked + untracked-but-not-ignored files under folder, relative to folder. */
export async function gitListFiles(folder: string): Promise<string[]> {
  const out = await git(folder, ['ls-files', '--cached', '--others', '--exclude-standard', '--deduplicate', '-z', '--', '.']);
  return out.split('\0').filter(Boolean);
}
