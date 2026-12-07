// Working directories of processes: where an agent works decides which repository it belongs to.

import fs from 'node:fs';
import os from 'node:os';
import { LSOF_BIN, runHelper } from './system.js';

/** How long `lsof` gets to read the working directories of one scan. */
export const LSOF_TIMEOUT_MS = 1500;

/**
 * The working directories one scan read. A PID missing from `cwds` was read and has none to go by:
 * it works in `/`, is gone, or is another user's. Unless `failed`: then the lookup gave no answer
 * (`lsof` timed out, could not start, or still runs from an earlier scan), a PID missing from
 * `cwds` was not read at all, and `cwds` holds what `lsof` printed before its timeout.
 */
export type CwdLookup =
  | { cwds: Map<number, string>; failed: false }
  | { cwds: Map<number, string>; failed: true; error: string };

/**
 * Rejects `/` (says nothing about a repository), relative/empty strings, Linux kernel `(deleted)`
 * markers on removed working directories, and Linux `lsof` stdout diagnostics such as
 * `/proc/1/cwd (readlink: Permission denied)` that `lsof` prints with exit code 0.
 */
function isUsableCwdPath(rawPath: string): boolean {
  if (!rawPath || rawPath === '/' || !rawPath.startsWith('/')) return false;
  if (rawPath.endsWith(' (deleted)')) return false;
  if (/\s\((?:readlink|stat): [^)]+\)$/.test(rawPath)) return false;
  return true;
}

/**
 * Parses `lsof -a -d cwd -p <pids> -Fn` output (`p<pid>` / `n<path>` records).
 */
export function parseLsofCwdOutput(stdout: string): Map<number, string> {
  const cwdMap = new Map<number, string>();
  let currentPid: number | null = null;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) {
      currentPid = Number(line.slice(1));
    } else if (line.startsWith('n') && currentPid !== null) {
      const rawPath = line.slice(1).trim();
      if (isUsableCwdPath(rawPath)) {
        cwdMap.set(currentPid, rawPath);
      }
    }
  }
  return cwdMap;
}

/**
 * `lsof` for the working directories of `pids`. It exits with 1 when one of them is gone or another
 * user's, prints the others and nothing on stderr (measured on macOS, 07.12.2026): it ran to its end
 * and read what there is. Only an `lsof` that did not end by itself gave no answer.
 */
export async function resolveCwdsViaLsof(
  pids: number[],
  lsofBin: string = LSOF_BIN,
  timeoutMs: number = LSOF_TIMEOUT_MS,
): Promise<CwdLookup> {
  try {
    const { stdout } = await runHelper(lsofBin, ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fn'], { timeoutMs });
    return { cwds: parseLsofCwdOutput(stdout), failed: false };
  } catch (err) {
    const { stdout, code } = err as { stdout?: unknown; code?: unknown };
    const cwds = typeof stdout === 'string' ? parseLsofCwdOutput(stdout) : new Map<number, string>();
    // An exit code: it ran to its end
    if (typeof code === 'number') return { cwds, failed: false };
    // None: it timed out (what it printed by then is kept), could not start, or still runs from an
    // earlier scan. Every directory "none" then put a dev server an agent had started in another
    // repository back into its kill plan (safety review, maintainer decision 07.12.2026)
    const message = err instanceof Error ? err.message : String(err);
    return { cwds, failed: true, error: `lsof: ${message.split('\n')[0]}` };
  }
}

/**
 * Resolves the working directory (`cwd`) for a list of PIDs: `/proc/<pid>/cwd` on Linux,
 * `lsof` elsewhere. Unresolvable PIDs are simply missing from the result (see `CwdLookup`).
 */
export async function resolveProcessCwds(
  pids: number[],
  readLink: (target: string) => string = fs.readlinkSync,
  platform: NodeJS.Platform = process.platform,
  hasProc?: () => boolean,
  lsofFallback: (pids: number[]) => Promise<CwdLookup> = resolveCwdsViaLsof,
): Promise<CwdLookup> {
  const cwdMap = new Map<number, string>();
  if (pids.length === 0) return { cwds: cwdMap, failed: false };

  if (platform === 'linux') {
    const procAvailable = hasProc ? hasProc() : readLink !== fs.readlinkSync || fs.existsSync('/proc/self');
    if (procAvailable) {
      for (const pid of pids) {
        try {
          const cwd = readLink(`/proc/${pid}/cwd`);
          if (isUsableCwdPath(cwd)) cwdMap.set(pid, cwd);
        } catch {
          // Process gone or owned by another user
        }
      }
      // On Linux, /proc/<pid>/cwd is the authoritative kernel interface: falling back to lsof when
      // cwdMap is empty (all PIDs in "/" or owned by another user) cannot read more, adds ~700 ms
      // on Docker hosts, and emits "/proc/<pid>/cwd (readlink: Permission denied)" on stdout
      // (Linux verification, 07.12.2026).
      return { cwds: cwdMap, failed: false };
    }
  }

  return lsofFallback(pids);
}

/**
 * The home directory as strayps compares it: HOME=/Users/x/ names the same directory as /Users/x.
 * With the slash, an agent started in the home directory was not seen as working there, and its
 * kill plan took along the other agents started there (safety review, 21.11.2026).
 */
export function homeDirectory(): string {
  return os.homedir().replace(/\/+$/, '');
}
