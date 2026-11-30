// Which repository strayps was started in, if any. Its agents are the ones the list marks as
// "this repo", that are never called stale, and that pause holds. Started in the home directory or
// in a folder of repositories, the start directory used to count as one huge repository: every
// agent under it was protected, STALE never came, and pause offered every session of the machine
// (maintainer decision, 29.11.2026: without a repository, no session is protected and pause is off).

import fs from 'node:fs';
import path from 'node:path';
import { homeDirectory } from './processes/cwd.js';

/** What a person reads when strayps runs without a current repository. */
export const NO_REPOSITORY_NOTICE = 'No current repository: no session is protected and pause is off.';
export const NO_REPOSITORY_HINT = 'Start strayps in the repository you work in, or use strayps watch <dir>.';

export interface FindRepositoryOptions {
  /** The home directory (default: the user's). It never counts as a repository. */
  homeDir?: string;
  /** True when something is there (default: `lstat`, which never opens or follows it). */
  entryExists?: (entry: string) => boolean;
}

function realPath(dir: string): string {
  try {
    // working directories are reported as real paths (lsof, /proc); /tmp is /private/tmp on macOS
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/**
 * Only `lstat`: `.git` is never opened, so a FIFO there cannot make strayps hang, and a link there
 * is never followed. A worktree or a submodule has a `.git` file; it counts like the directory.
 */
function lstatSays(entry: string): boolean {
  try {
    fs.lstatSync(entry);
    return true;
  } catch {
    return false;
  }
}

/**
 * The root of the repository `startDir` lies in: the nearest directory, `startDir` itself or one
 * above it, that has a `.git`. A subdirectory maps to the root of its repository, as git does it.
 * Null when there is none. The home directory and `/` never count, even with a `.git` (a dotfiles
 * repository), and the search stops there: above them lies no project of the user's.
 */
export function findRepository(startDir: string, options: FindRepositoryOptions = {}): string | null {
  const home = realPath(options.homeDir ?? homeDirectory());
  const exists = options.entryExists ?? lstatSays;
  let dir = realPath(startDir);
  for (;;) {
    if (dir === home || dir === path.parse(dir).root) return null;
    if (exists(path.join(dir, '.git'))) return dir;
    dir = path.dirname(dir);
  }
}
